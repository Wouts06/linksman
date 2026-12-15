<?php
/**
 * One-off/occasional admin tool: loads golf-courses.json (produced by scripts/golfdb/extract.mjs
 * — see its README) into the osm_courses table, replacing whatever was there before. Run this by
 * visiting the URL in a browser (with the key) after uploading BOTH this file and a fresh
 * golf-courses.json into this same linksman-api folder. Safe to re-run any time you want to
 * refresh the data with a newer OSM extract — it's a full replace, not an incremental merge, so
 * there's nothing to get out of sync.
 *
 * Usage: GET /import-courses.php?key=<ADMIN_IMPORT_KEY>
 */

// 15 Dec -- the 14 Dec "show everything" extractor fix originally meant every hole in
// golf-courses.json carried the FULL course-wide bunker/hazard/fairway list instead of a thin
// per-hole slice, ballooning a real re-import's golf-courses.json from ~10MB to ~270MB and
// crashing this script outright: the browser showed a bare "HTTP ERROR 500" with a completely
// empty body (not even this script's own json_error()/json_response() JSON output), and
// confirmed via the browser's own DevTools Network tab as net::ERR_HTTP_RESPONSE_CODE_FAILURE
// after only ~2 seconds -- too fast to be max_execution_time, and too corrupted a response to be
// PHP's own catchable "memory_limit exceeded" fatal. That pointed to the PHP worker being killed
// outright by the host's real (container/process-level) RAM ceiling while decoding the file, a
// harder limit than ini_set() can touch from inside the script. The REAL fix is in
// scripts/golfdb/extract.mjs (15 Dec): bunkers/hazards/fairways are now stored ONCE per course
// instead of once per hole, which shrinks golf-courses.json back down to roughly its original
// size -- see that file's 15 Dec comment. The memory/time ceiling raise below stays as a
// defensive margin (a future bigger region extract could still be considerably larger than the 3
// Nov baseline) but is no longer load-bearing the way it looked like it might need to be. The @
// suppresses a warning on hosts where these are locked at PHP_INI_SYSTEM scope and can't be
// overridden per-script -- if that's the case here, this becomes a no-op and the real fallback is
// asking the host to raise memory_limit/max_execution_time for this script instead.
@ini_set('memory_limit', '512M');
@set_time_limit(300); // 5 minutes -- generous for a one-off admin import, never meant to be instant

// Surfaces a FATAL error (the uncatchable kind above) as a real JSON body instead of the blank
// page the user saw, so a re-run that still fails is actually diagnosable from the browser alone,
// without needing host-level PHP error log access. Only fires if nothing else already answered
// the request (a normal catchable-Exception failure already gets its own json_error() below, and
// the normal success path already sent json_response()).
register_shutdown_function(function () {
    $e = error_get_last();
    if ($e && in_array($e['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true)) {
        if (!headers_sent()) {
            http_response_code(500);
            header('Content-Type: application/json');
        }
        echo json_encode([
            'error' => 'Fatal error during import (likely memory_limit or max_execution_time): ' . $e['message'],
            'file' => $e['file'],
            'line' => $e['line'],
        ]);
    }
});

require_once __DIR__ . '/common.php';
send_common_headers();

if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    json_error(405, 'Use GET');
}

// Simple shared-secret gate -- this endpoint writes to the database, so it shouldn't be left
// open for anyone who finds the URL to re-trigger. Not meant to be high-security (it only ever
// loads a static local file you yourself uploaded, it can't be fed arbitrary data over the
// network), just enough to stop drive-by hits from re-running it pointlessly.
$key = $_GET['key'] ?? '';
if (!defined('ADMIN_IMPORT_KEY') || ADMIN_IMPORT_KEY === '' || !hash_equals(ADMIN_IMPORT_KEY, $key)) {
    json_error(403, 'Missing or incorrect key');
}

$jsonPath = __DIR__ . '/golf-courses.json';
if (!file_exists($jsonPath)) {
    json_error(400, 'golf-courses.json not found next to this script -- upload it first (see scripts/golfdb/README.md)');
}

$raw = file_get_contents($jsonPath);
$data = json_decode($raw, true);
if (json_last_error() !== JSON_ERROR_NONE || !isset($data['courses']) || !is_array($data['courses'])) {
    json_error(400, 'golf-courses.json is not valid (expected {"courses": [...]})');
}

$db = get_db();

// Full replace, not a merge -- simplest correct behavior for "re-run whenever you have a fresher
// extract," and avoids ever accumulating stale/duplicate rows from an older import. Deliberately
// OUTSIDE the transaction below: TRUNCATE is a DDL statement, and MySQL auto-commits (ends) any
// open transaction the moment a DDL statement runs, whether or not you asked for one -- wrapping
// it in beginTransaction()/commit() doesn't make it rollback-able, it just leaves PDO's own
// "am I in a transaction" bookkeeping out of sync with the server, which fails confusingly later
// (caught this exact mistake while testing locally: commit() errored with "There is no active
// transaction" because the TRUNCATE had already silently ended it).
$db->exec('TRUNCATE TABLE osm_courses');

$db->beginTransaction();
try {
    $insert = $db->prepare(
        'INSERT INTO osm_courses (name, lat, lon, hole_count, data_json) VALUES (?, ?, ?, ?, ?)'
    );
    $inserted = 0;
    foreach ($data['courses'] as $course) {
        if (!isset($course['name'], $course['lat'], $course['lon'], $course['holes']) || !is_array($course['holes'])) {
            continue; // skip anything malformed rather than aborting the whole import
        }
        // 15 Dec -- data_json now stores bunkers/hazards/fairways ONCE per course, alongside
        // holes, instead of extract.mjs inlining them into every hole (see that file's 15 Dec
        // comment for why). course-geometry.php reads this same {holes, bunkers, hazards,
        // fairways} shape back out and serves it to the app the same way.
        $insert->execute([
            $course['name'],
            (float) $course['lat'],
            (float) $course['lon'],
            count($course['holes']),
            json_encode([
                'holes' => $course['holes'],
                'bunkers' => $course['bunkers'] ?? [],
                'hazards' => $course['hazards'] ?? [],
                'fairways' => $course['fairways'] ?? [],
            ]),
        ]);
        $inserted++;
    }
    $db->commit();
} catch (Exception $e) {
    $db->rollBack();
    json_error(500, 'Import failed: ' . $e->getMessage());
}

json_response(200, [
    'ok' => true,
    'imported' => $inserted,
    'skipped' => count($data['courses']) - $inserted,
    'generatedAt' => $data['generatedAt'] ?? null,
]);
