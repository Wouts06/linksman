<?php
/**
 * Finds golf courses near a point, from the offline-imported osm_courses table (3 Nov,
 * reliability round) instead of a live Overpass API call — see scripts/golfdb/README.md for how
 * that table gets populated. No auth required; this is public reference data, same as the live
 * OSM lookup it replaces.
 *
 * Usage: GET /nearby-courses.php?lat=<lat>&lon=<lon>&radius=<meters>
 * Returns: { courses: [{id, name, lat, lon, holeCount, distanceMeters}, ...] }, nearest first.
 */
require_once __DIR__ . '/common.php';
send_common_headers();

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    json_error(405, 'Use GET');
}

$lat = isset($_GET['lat']) ? (float) $_GET['lat'] : null;
$lon = isset($_GET['lon']) ? (float) $_GET['lon'] : null;
$radius = isset($_GET['radius']) ? (float) $_GET['radius'] : 40000.0;
$radius = max(1000.0, min($radius, 80000.0)); // clamp 1-80km, same bounds as the old live endpoint

if ($lat === null || $lon === null || !is_finite($lat) || !is_finite($lon)) {
    json_error(400, 'Missing/invalid lat, lon parameters');
}

// Cheap bounding-box pre-filter in SQL (using the indexed lat/lon columns) before computing exact
// great-circle distance in PHP — plenty fast for a few hundred/thousand rows, no need for a real
// spatial index on a shared-hosting MySQL instance. 1 degree latitude is always ~111.32km; 1
// degree longitude shrinks by cos(latitude), approximated here since this is just a prefilter
// (the exact haversine check below is what actually decides inclusion).
$latPad = $radius / 111320.0;
$lonPad = $radius / (111320.0 * max(cos(deg2rad($lat)), 0.15));

$db = get_db();
$stmt = $db->prepare(
    'SELECT id, name, lat, lon, hole_count FROM osm_courses
     WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?'
);
$stmt->execute([$lat - $latPad, $lat + $latPad, $lon - $lonPad, $lon + $lonPad]);

$R = 6371000.0;
$results = [];
foreach ($stmt->fetchAll() as $row) {
    $dLat = deg2rad($row['lat'] - $lat);
    $dLon = deg2rad($row['lon'] - $lon);
    $a = sin($dLat / 2) ** 2 + cos(deg2rad($lat)) * cos(deg2rad($row['lat'])) * sin($dLon / 2) ** 2;
    $distanceMeters = $R * 2 * asin(min(1.0, sqrt($a)));
    if ($distanceMeters > $radius) continue; // bbox prefilter is a superset; trim to the real circle
    $results[] = [
        'id' => (int) $row['id'],
        'name' => $row['name'],
        'lat' => (float) $row['lat'],
        'lon' => (float) $row['lon'],
        'holeCount' => (int) $row['hole_count'],
        'distanceMeters' => round($distanceMeters),
    ];
}

usort($results, fn($a, $b) => $a['distanceMeters'] <=> $b['distanceMeters']);
json_response(200, ['courses' => array_slice($results, 0, 20)]);
