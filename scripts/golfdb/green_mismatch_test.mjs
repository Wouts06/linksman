// Scratch verification script (testbuild-only, not delivered) for the 21 Dec green-matching fixes
// (two rounds: the distance sanity check, then the distance-based tie-break), reproducing the real
// Stellenbosch Golf Club / De Zalze report against the actual extract.mjs run() function, against a
// small synthetic fixture with two holes:
//  - hole 12: has a genuinely correct nearby green (~5m away, 1 vertex, no ref) competing against a
//    wrong green ~930m away (4 vertices, no ref) that would still win the OLD "prefer more
//    vertices" tie-break despite being wrong. Confirms the fix prefers the correct, closer one.
//  - hole 13: has only a wrong-ish green ~156m away (no ref, no closer alternative). Confirms the
//    original distance sanity check still rejects an implausible match when nothing better exists.
import { run } from "./extract.mjs";

const haversineMeters = (lat1, lon1, lat2, lon2) => {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
};

const courses = await run("./green_mismatch_fixture.osm.pbf", "/tmp/green_mismatch_out.json");
const course = courses.find((c) => c.name === "Test Links");
if (!course) throw new Error("course not found in output");

let failed = false;

// --- hole 12: correct nearby green should win despite having fewer vertices than the wrong one ---
const hole12 = course.holes.find((h) => h.number === 12);
if (!hole12) throw new Error("hole 12 not found");
const teeToGreen12 = haversineMeters(hole12.teeLat, hole12.teeLon, hole12.greenLat, hole12.greenLon);
console.log("hole 12:", JSON.stringify({
  greenLat: hole12.greenLat, greenLon: hole12.greenLon,
  greenPolygon: hole12.greenPolygon,
  teeToGreenMeters: Math.round(teeToGreen12),
}));
if (teeToGreen12 > 300) {
  console.error(`FAIL (hole 12): green is ${Math.round(teeToGreen12)}m from tee -- the far, wrong green was used instead of the correct nearby one.`);
  failed = true;
} else if (hole12.greenPolygon == null) {
  console.error("FAIL (hole 12): greenPolygon is null -- the correct, genuinely-nearby green (fewer vertices than the wrong one) should have won the tie-break and been trusted.");
  failed = true;
} else {
  console.log("PASS (hole 12): correct nearby green won the tie-break over the wrong, more-detailed far green.");
}

// --- hole 13: a wrong-ish green ~156m away, with nothing closer competing, should still be rejected ---
const hole13 = course.holes.find((h) => h.number === 13);
if (!hole13) throw new Error("hole 13 not found");
const teeToGreen13 = haversineMeters(hole13.teeLat, hole13.teeLon, hole13.greenLat, hole13.greenLon);
console.log("hole 13:", JSON.stringify({
  greenLat: hole13.greenLat, greenLon: hole13.greenLon,
  greenPolygon: hole13.greenPolygon,
  teeToGreenMeters: Math.round(teeToGreen13),
}));
if (hole13.greenPolygon != null) {
  console.error("FAIL (hole 13): greenPolygon is non-null -- the ~156m-away candidate should have been rejected by the distance sanity check (nothing closer exists for this hole).");
  failed = true;
} else if (teeToGreen13 > 300) {
  console.error(`FAIL (hole 13): green is ${Math.round(teeToGreen13)}m from tee -- expected it to keep its own short, sane line-endpoint pair.`);
  failed = true;
} else {
  console.log("PASS (hole 13): implausible ~156m-away green correctly rejected; hole kept its own line-endpoint pair.");
}

if (failed) process.exit(1);
console.log("ALL CHECKS PASSED");
