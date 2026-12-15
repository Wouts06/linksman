<?php
/**
 * Fetches one course's full hole data (par/stroke index/tee/green per hole, plus the course's
 * bunkers/hazards/fairways) from the offline-imported osm_courses table (3 Nov, reliability
 * round) — see scripts/golfdb/README.md. No auth required; this is public reference data, same
 * as the live OSM lookup it replaces.
 *
 * Usage: GET /course-geometry.php?id=<id>
 *     or: GET /course-geometry.php?lat=<lat>&lon=<lon>  (nearest imported course within ~1.5km —
 *         used when the app only has a name-search result's location, not one of our own ids,
 *         e.g. right after a Nominatim name search, before falling back to a live OSM lookup)
 * Returns: {id, name, lat, lon, holeCount, holes: [...], bunkers: [...], hazards: [...],
 * fairways: [...]} or 404 if nothing matches.
 *
 * 15 Dec -- bunkers/hazards/fairways used to be embedded directly on every hole in `holes`
 * (data_json stored them that way, duplicated per hole). They're now returned ONCE here, at the
 * top level, matching how data_json itself now stores them (see import-courses.php's 15 Dec
 * comment) -- this alone makes this endpoint's response ~26x smaller for an 18-hole course.
 * src/App.jsx's fetchCourseGeometryFromDB re-attaches them onto each hole client-side after
 * fetching (mirroring collectAllPolygons, the live-OSM path's identical in-memory pattern), so
 * every other consumer in the app still sees hole.bunkers/.hazards/.fairways populated exactly
 * as before -- this is a pure transport optimization, not a behavior change.
 */
require_once __DIR__ . '/common.php';
send_common_headers();

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    json_error(405, 'Use GET');
}

$db = get_db();

function respond_course($row) {
    $decoded = json_decode($row['data_json'], true);
    // Defensive fallback for a stale row stored by the pre-15-Dec import-courses.php (data_json
    // was a bare holes array then, not {holes, bunkers, hazards, fairways}) -- shouldn't exist
    // after a fresh re-import (it's a full truncate-and-reload), but costs nothing to handle
    // cleanly rather than erroring if one ever does slip through.
    if (isset($decoded[0]) || !isset($decoded['holes'])) {
        $decoded = ['holes' => $decoded, 'bunkers' => [], 'hazards' => [], 'fairways' => []];
    }
    json_response(200, [
        'id' => (int) $row['id'],
        'name' => $row['name'],
        'lat' => (float) $row['lat'],
        'lon' => (float) $row['lon'],
        'holeCount' => (int) $row['hole_count'],
        'holes' => $decoded['holes'] ?? [],
        'bunkers' => $decoded['bunkers'] ?? [],
        'hazards' => $decoded['hazards'] ?? [],
        'fairways' => $decoded['fairways'] ?? [],
    ]);
}

if (isset($_GET['id'])) {
    $id = (int) $_GET['id'];
    $stmt = $db->prepare('SELECT id, name, lat, lon, hole_count, data_json FROM osm_courses WHERE id = ?');
    $stmt->execute([$id]);
    $row = $stmt->fetch();
    if (!$row) json_error(404, 'No imported course with that id');
    respond_course($row);
}

if (isset($_GET['lat']) && isset($_GET['lon'])) {
    $lat = (float) $_GET['lat'];
    $lon = (float) $_GET['lon'];
    // ~1.5km match radius — tight enough that this only fires when it's really the same course
    // (a Nominatim result's point and our own imported course's anchor point can be slightly
    // different spots on the same property), not a different nearby course.
    $radiusMeters = 1500.0;
    $latPad = $radiusMeters / 111320.0;
    $lonPad = $radiusMeters / (111320.0 * max(cos(deg2rad($lat)), 0.15));
    $stmt = $db->prepare(
        'SELECT id, name, lat, lon, hole_count, data_json FROM osm_courses
         WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?'
    );
    $stmt->execute([$lat - $latPad, $lat + $latPad, $lon - $lonPad, $lon + $lonPad]);
    $R = 6371000.0;
    $best = null; $bestDist = INF;
    foreach ($stmt->fetchAll() as $row) {
        $dLat = deg2rad($row['lat'] - $lat);
        $dLon = deg2rad($row['lon'] - $lon);
        $a = sin($dLat / 2) ** 2 + cos(deg2rad($lat)) * cos(deg2rad($row['lat'])) * sin($dLon / 2) ** 2;
        $d = $R * 2 * asin(min(1.0, sqrt($a)));
        if ($d < $bestDist) { $bestDist = $d; $best = $row; }
    }
    if (!$best || $bestDist > $radiusMeters) json_error(404, 'No imported course near that location');
    respond_course($best);
}

json_error(400, 'Need either id, or lat+lon');
