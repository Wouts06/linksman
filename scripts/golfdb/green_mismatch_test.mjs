// Scratch verification script (testbuild-only, not delivered) for the 21 Dec green-matching
// sanity-check fix: reproduces the real Stellenbosch Golf Club / De Zalze report against the
// actual extract.mjs run() function, against a small synthetic fixture.
import { run } from "./extract.mjs";

const courses = await run("./green_mismatch_fixture.osm.pbf", "/tmp/green_mismatch_out.json");
const course = courses.find((c) => c.name === "Test Links");
if (!course) throw new Error("course not found in output");
const hole12 = course.holes.find((h) => h.number === 12);
if (!hole12) throw new Error("hole 12 not found");

const haversineMeters = (lat1, lon1, lat2, lon2) => {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
};

const teeToGreen = haversineMeters(hole12.teeLat, hole12.teeLon, hole12.greenLat, hole12.greenLon);

console.log(JSON.stringify({
  teeLat: hole12.teeLat, teeLon: hole12.teeLon,
  greenLat: hole12.greenLat, greenLon: hole12.greenLon,
  greenPolygon: hole12.greenPolygon,
  teeToGreenMeters: Math.round(teeToGreen),
}, null, 2));

if (teeToGreen > 300) {
  console.error(`FAIL: hole 12's green is ${Math.round(teeToGreen)}m from its own tee -- the far, wrong green was used.`);
  process.exit(1);
}
if (hole12.greenPolygon != null) {
  console.error("FAIL: hole 12 kept a (wrong) greenPolygon instead of rejecting the implausible match.");
  process.exit(1);
}
console.log("PASS: hole 12 kept its own nearby tee-to-green pair; the far wrong green was rejected.");
