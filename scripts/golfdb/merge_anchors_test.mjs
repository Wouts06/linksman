// Regression test for the 8 Nov "find courses near me re-downloaded the extract and shows
// Metropolitan Golf Course as two separate courses, but the name search shows it as one" report.
//
// Root cause: extract.mjs built one courseAnchors entry per leisure=golf_course way/node with no
// merging across same-named, nearby ways -- real-world case is Metropolitan Golf Course, Cape
// Town, mapped as a 10-hole way and an 8-hole way with zero overlap. The live "search by name"
// path already had this fix (combineMultiWayCourseResults in src/App.jsx, 6 Nov); this offline
// pipeline never got the equivalent, so a re-extracted/re-imported Metropolitan came out of
// osm_courses (and therefore "find courses near me", which reads that table directly) as two
// separate importable courses instead of one.
//
// Fix: mergeMultiWayCourseAnchors(anchors), called right after courseAnchors is built in
// extract.mjs, mirrors the live fix's name+proximity logic (normalized-name grouping, then
// greedy proximity clustering within ~3 miles converted to metres) against this pipeline's own
// anchor shape. This is a plain Node-level unit test against that function directly -- no
// osmium/.pbf tooling needed, unlike the extraction pipeline's own earlier (sandbox-only, never
// delivered) fixture tests -- so this one can actually be re-run by anyone with just `node`.
//
// Run: node merge_anchors_test.mjs

import { mergeMultiWayCourseAnchors } from "./extract.mjs";

function logStep(msg) { console.log("•", msg); }
function approxEqual(a, b, eps = 1e-6) { return Math.abs(a - b) < eps; }

// --- Case 1: the real-world bug shape -- two same-named, nearby golf_course anchors (a 10-hole
// way + an 8-hole way standing in for polygons/hole-counts here as any two polygons) must merge
// into ONE anchor carrying BOTH polygons. ---
const metroA = { id: "way/101", name: "Metropolitan Golf Course", polygons: [[{ lat: -33.9010, lon: 18.3998 }, { lat: -33.9010, lon: 18.4022 }, { lat: -33.8990, lon: 18.4022 }, { lat: -33.8990, lon: 18.3998 }]], lat: -33.9000, lon: 18.4010 };
const metroB = { id: "way/102", name: "Metropolitan Golf Course", polygons: [[{ lat: -33.9010, lon: 18.4028 }, { lat: -33.9010, lon: 18.4052 }, { lat: -33.8990, lon: 18.4052 }, { lat: -33.8990, lon: 18.4028 }]], lat: -33.9000, lon: 18.4040 }; // ~280m east of metroA -- same shape as the real course

// --- Case 2: a same-named course on the other side of the world -- must NOT merge in. ---
const metroFar = { id: "way/103", name: "Metropolitan Golf Course", polygons: [[{ lat: 40.7000, lon: -74.0000 }, { lat: 40.7000, lon: -73.9980 }, { lat: 40.7020, lon: -73.9980 }, { lat: 40.7020, lon: -74.0000 }]], lat: 40.7010, lon: -73.9990 };

// --- Case 3: a different-named course physically adjacent to Metropolitan -- must NOT merge in,
// despite being well within the 3-mile proximity radius, since the name doesn't match. ---
const neighbour = { id: "way/104", name: "Neighbour Links", polygons: [[{ lat: -33.9010, lon: 18.4058 }, { lat: -33.9010, lon: 18.4082 }, { lat: -33.8990, lon: 18.4082 }, { lat: -33.8990, lon: 18.4058 }]], lat: -33.9000, lon: 18.4070 };

// --- Case 4: an unnamed golf_course anchor (rare, but real -- a node with no name tag at all)
// must pass through untouched, not crash on normalizeCourseName(null)/grouping. ---
const unnamed = { id: "node/999", name: null, polygons: [], lat: 10, lon: 10 };

const result = mergeMultiWayCourseAnchors([metroA, metroB, metroFar, neighbour, unnamed]);

logStep(`Input: 5 anchors. Output: ${result.length} anchor(s): ${result.map((a) => `${a.name || "(unnamed)"} [${a.polygons.length} polygon(s)]`).join(", ")}`);

if (result.length !== 4) {
  throw new Error(`Expected 4 anchors after merging (metroA+metroB combined, metroFar/neighbour/unnamed untouched), got ${result.length}`);
}

const merged = result.find((a) => a.name === "Metropolitan Golf Course" && a.polygons.length === 2);
if (!merged) throw new Error("Expected ONE merged 'Metropolitan Golf Course' anchor carrying both member polygons (2 total)");
logStep("ASSERT: metroA + metroB merged into a single anchor carrying both polygons");

// Merged anchor's centroid should be the average of the two members' own lat/lon, not either one
// individually (sanity check that mergeMultiWayCourseAnchors computes its own centroid rather
// than just keeping the first member's).
const expectedLat = (metroA.lat + metroB.lat) / 2, expectedLon = (metroA.lon + metroB.lon) / 2;
if (!approxEqual(merged.lat, expectedLat) || !approxEqual(merged.lon, expectedLon)) {
  throw new Error(`Expected merged anchor centroid (${expectedLat}, ${expectedLon}), got (${merged.lat}, ${merged.lon})`);
}
logStep("ASSERT: merged anchor's lat/lon is the centroid of its member anchors");

const metroFarStillSeparate = result.filter((a) => a.name === "Metropolitan Golf Course" && a.polygons.length === 1);
if (metroFarStillSeparate.length !== 1) throw new Error(`Expected the far-away same-named course to stay separate (1 polygon, not merged in), got ${metroFarStillSeparate.length} matching anchor(s)`);
logStep("ASSERT: the same-named course 5000+ miles away stayed its own separate anchor");

const neighbourStillSeparate = result.find((a) => a.name === "Neighbour Links");
if (!neighbourStillSeparate) throw new Error("Expected the differently-named nearby course to stay separate");
logStep("ASSERT: the differently-named, physically adjacent course stayed separate (name must match to merge)");

const unnamedPassedThrough = result.find((a) => a.id === "node/999");
if (!unnamedPassedThrough) throw new Error("Expected the unnamed anchor to pass through unchanged, not be dropped or crash");
logStep("ASSERT: an unnamed golf_course anchor passes through untouched (no crash on normalizeCourseName(null))");

console.log("\nALL CHECKS PASSED");
