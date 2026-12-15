// Regression test for the 14 Dec "Durbanville Golf Course bunkers not showing up" fix.
//
// Root cause (confirmed via a real user report + the raw offline-DB JSON for Durbanville Golf
// Club): this offline extractor (extract.mjs) still attributed each bunker/hazard to exactly ONE
// "nearest" hole (nearestHoleNumber(..., "both")) -- a scheme the live fetch path (src/App.jsx)
// explicitly abandoned on 7 Nov in favor of "every hole gets the identical full course-wide list,
// since OSM gives these features no real per-hole ownership data at all" -- but that 7 Nov
// reversal was never ported into this offline pipeline. Separately, this pipeline never parsed
// OSM relations (multipolygons) at all, so a bunker/hazard/green/fairway mapped as a relation
// (confirmed real on 6 Nov via a user's own OSM edit screenshot: golf=water_hazard +
// type=multipolygon) was invisible to every course ever imported through it.
//
// This test exercises BOTH fixes together against a small, real .osm.pbf fixture (relation_
// fixture.osm.pbf, built with pyosmium -- see build_fixture.py's comments in the project
// milestone doc for how to regenerate it) containing:
//   - a golf_course boundary way with two holes (tee+green pairs) laid out east-to-west
//   - a bunker mapped as a plain way, geometrically close to hole 1 only
//   - a fairway mapped as a plain way, geometrically close to hole 1 only
//   - a water hazard mapped as a RELATION (type=multipolygon, golf=water_hazard on the relation,
//     its member way left untagged -- the normal/expected real-world shape), sitting almost
//     exactly on the boundary between hole 1's green and hole 2's tee -- the OLD single-winner
//     "nearest hole" attribution would have given this to only one of the two holes, AND the old
//     pipeline would never have collected it at all, since relations were unparsed entirely.
//
// Calls extract.mjs's own exported run() directly against the fixture (no CLI/argv involved) --
// this is a full pipeline test, not a narrow unit test, because the bug lived in how several
// pieces (PBF relation parsing, member-way resolution, per-hole attribution) fit together, not in
// any one function in isolation.
//
// Run: node show_everything_relations_test.mjs
// To confirm this test actually catches a regression: temporarily restore the pre-14-Dec
// extract.mjs/pbf-osm-reader.mjs (per-hole nearestHoleNumber attribution, no relation support)
// and re-run -- it fails with "Expected course-level bunker list to have exactly 1 entry" (or,
// with relations reverted, "Expected course-level hazard list to have exactly 1 entry").
//
// 15 Dec update: bunkers/hazards/fairways moved from being copied onto every hole (what this test
// originally asserted) to being stored ONCE on the course object instead -- see extract.mjs's 15
// Dec comment for why (the per-hole copies were fine in memory but bloated golf-courses.json
// ~26x once written to disk, crashing the PHP import). The "show everything" behavior itself is
// unchanged -- every hole still effectively sees the full course-wide list, just via one shared
// course-level field now instead of a duplicated per-hole one -- so this test now asserts against
// course.bunkers/course.hazards/course.fairways, and additionally asserts the holes themselves
// stay free of their own copies (a regression back to per-hole duplication would silently
// reintroduce the file-size blowup without breaking any behavior a user would notice).

import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { run } from "./extract.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "relation_fixture.osm.pbf");
const outputPath = join(here, ".show_everything_relations_test.out.json");

function logStep(msg) { console.log("•", msg); }

const courses = await run(fixturePath, outputPath);

if (courses.length !== 1) throw new Error(`Expected exactly 1 course in the fixture, got ${courses.length}`);
const course = courses[0];
logStep(`Extracted course "${course.name}" with ${course.holeCount} hole(s)`);

if (course.holeCount !== 2) throw new Error(`Expected 2 holes, got ${course.holeCount}`);
const [h1, h2] = course.holes;

// --- "Show everything" assertions: the course carries ONE course-wide list (15 Dec: stored once
// on the course, not duplicated per hole -- see extract.mjs's 15 Dec comment), and neither hole
// carries its own copy. ---
if (!course.bunkers || course.bunkers.length !== 1) throw new Error(`Expected course-level bunker list to have exactly 1 entry, got ${JSON.stringify(course.bunkers)}`);
logStep("ASSERT: course carries exactly 1 bunker at the course level");

if (!course.fairways || course.fairways.length !== 1) throw new Error(`Expected course-level fairway list to have exactly 1 entry, got ${JSON.stringify(course.fairways)}`);
logStep("ASSERT: course carries exactly 1 fairway at the course level, and fairways are collected at all (GOLF_WAY_VALUES includes \"fairway\")");

// --- Relation-handling assertions: the water hazard was mapped as a relation, not a plain way --
// it must still show up, with its member way's real geometry resolved, and the correct "kind". ---
if (!course.hazards || course.hazards.length !== 1) throw new Error(`Expected course-level hazard list to have exactly 1 entry (the relation-sourced water hazard), got ${JSON.stringify(course.hazards)}`);
logStep("ASSERT: course carries exactly 1 hazard at the course level, sourced from a relation");

// --- No-duplication assertion: a regression back to per-hole copies would reintroduce the ~26x
// file-size blowup without changing any behavior a user would notice, so this is the only thing
// standing between us and that bug coming back silently. ---
if (h1.bunkers != null || h1.hazards != null || h1.fairways != null) {
  throw new Error(`Expected holes to carry NO per-hole bunkers/hazards/fairways (stored at the course level instead) -- hole 1 had bunkers=${JSON.stringify(h1.bunkers)}, hazards=${JSON.stringify(h1.hazards)}, fairways=${JSON.stringify(h1.fairways)}`);
}
if (h2.bunkers != null || h2.hazards != null || h2.fairways != null) {
  throw new Error(`Expected holes to carry NO per-hole bunkers/hazards/fairways (stored at the course level instead) -- hole 2 had bunkers=${JSON.stringify(h2.bunkers)}, hazards=${JSON.stringify(h2.hazards)}, fairways=${JSON.stringify(h2.fairways)}`);
}
logStep("ASSERT: neither hole carries its own bunkers/hazards/fairways copy (no per-hole duplication)");

const hazard = course.hazards[0];
if (hazard.kind !== "water_hazard") throw new Error(`Expected hazard kind "water_hazard", got "${hazard.kind}"`);
if (!hazard.vertices || hazard.vertices.length !== 5) {
  throw new Error(`Expected the relation's member way geometry to resolve to a closed 5-vertex ring, got ${hazard.vertices ? hazard.vertices.length : "none"} vertices -- relation member-way resolution is broken`);
}
logStep("ASSERT: the relation-mapped water hazard resolved to its member way's real 5-vertex ring geometry, with the correct kind");

console.log("\nALL CHECKS PASSED");
