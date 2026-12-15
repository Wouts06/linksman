// Regression test for the 14 Dec tap-to-reveal bunker/hazard distance feature (replaces the old
// always-on pill labels, per the user's explicit "Replace always-on labels" choice after reporting
// overlapping/garbled distance numbers and several circled bunkers with no label at all nearby).
//
// This does NOT spin up a browser/Playwright harness (the client-only React component tree isn't
// set up for component-level testing, and reconstructing the full course-search -> round-setup ->
// scoring-screen flow this round was judged not worth the cost vs. directly testing the actual new
// logic). Instead it extracts the REAL function source for hazardPolygonDistances,
// selectedHazardDistance and toggleHazardSelection (plus their small pure dependencies) directly out
// of src/App.jsx via regex and evals them, so this test runs against the exact shipped code, not a
// hand-retyped copy that could silently drift from it.
//
// The single most important thing this guards against: selectedHazardDistance/toggleHazardSelection
// must index into hole.bunkers/hole.hazards DIRECTLY, not into some distance-sorted copy of them —
// the old (pre-14-Dec) bunkerCarryDistances/waterHazardCarryDistances arrays sorted by distance,
// which silently breaks "which specific tapped shape is this" (see the long code comment above
// selectedHazardDistance in App.jsx). Test 3 below specifically catches a regression to that bug:
// it puts the FAR bunker at index 0 and the NEAR bunker at index 1, so a naive "distance-sorted
// lookup" implementation would return the wrong one for selected index 0.

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import vm from "vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(__dirname, "src/App.jsx"), "utf8");

function extractFunction(name) {
  const startMarker = `function ${name}(`;
  const startIdx = src.indexOf(startMarker);
  if (startIdx === -1) throw new Error(`could not find function ${name} in src/App.jsx`);
  // walk braces from the first `{` after the signature to find the matching closing `}`
  const braceStart = src.indexOf("{", startIdx);
  let depth = 0, i = braceStart;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) throw new Error(`unbalanced braces extracting ${name}`);
  return src.slice(startIdx, i + 1);
}

const fnNames = [
  "haversineMeters", "haversineYards", "nearestVertexFrom", "farthestVertexFrom",
  "hazardPolygonDistances", "selectedHazardDistance", "toggleHazardSelection",
];
const extracted = fnNames.map(extractFunction).join("\n\n");

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(extracted + "\nthis.__exports = { " + fnNames.join(", ") + " };", sandbox);
const { selectedHazardDistance, toggleHazardSelection, hazardPolygonDistances } = sandbox.__exports;

let failures = 0;
function check(label, cond) {
  if (cond) { console.log(`  ok - ${label}`); }
  else { console.error(`  FAIL - ${label}`); failures++; }
}

// ---- Test 1: toggleHazardSelection basic toggle semantics ----
console.log("Test 1: toggleHazardSelection");
{
  const a = toggleHazardSelection(null, "bunker", 0);
  check("selecting from null returns {type, index}", a && a.type === "bunker" && a.index === 0);
  const b = toggleHazardSelection(a, "bunker", 0);
  check("tapping the same shape again deselects (returns null)", b === null);
  const c = toggleHazardSelection(a, "bunker", 1);
  check("tapping a different index replaces the selection", c && c.type === "bunker" && c.index === 1);
  const d = toggleHazardSelection(a, "hazard", 0);
  check("tapping a different type replaces the selection even at the same index", d && d.type === "hazard" && d.index === 0);
}

// ---- Test 2: selectedHazardDistance basic correctness ----
console.log("Test 2: selectedHazardDistance basics");
{
  // anchor at (0,0); bunker vertices spread along the equator so front/back edges are unambiguous
  const bunkerVerts = [{ lat: 0, lon: 0.001 }, { lat: 0, lon: 0.002 }];
  const hazardVerts = [{ lat: 0, lon: 0.003 }, { lat: 0, lon: 0.004 }];
  const hole = { bunkers: [bunkerVerts], hazards: [{ kind: "water", vertices: hazardVerts }] };

  check("null selection returns null", selectedHazardDistance(null, hole, 0, 0) === null);
  check("null anchorLat returns null even with a selection", selectedHazardDistance({ type: "bunker", index: 0 }, hole, null, 0) === null);
  check("out-of-range bunker index returns null", selectedHazardDistance({ type: "bunker", index: 5 }, hole, 0, 0) === null);
  check("out-of-range hazard index returns null", selectedHazardDistance({ type: "hazard", index: 5 }, hole, 0, 0) === null);

  const bunkerDist = selectedHazardDistance({ type: "bunker", index: 0 }, hole, 0, 0);
  check("bunker selection returns kind 'bunker'", bunkerDist?.kind === "bunker");
  check("bunker selection's front/back come from the bunker's own vertices", bunkerDist?.front.lon === 0.001 && bunkerDist?.back.lon === 0.002);

  const hazardDist = selectedHazardDistance({ type: "hazard", index: 0 }, hole, 0, 0);
  check("hazard selection preserves the hazard's own kind ('water')", hazardDist?.kind === "water");
  check("hazard selection's front/back come from the hazard's own vertices", hazardDist?.front.lon === 0.003 && hazardDist?.back.lon === 0.004);
}

// ---- Test 3: the actual regression this feature was built to avoid — index alignment must be
// against hole.bunkers/hole.hazards directly, NOT a distance-sorted copy of them. ----
console.log("Test 3: selection index must align with hole.bunkers, not a distance-sorted copy");
{
  const anchorLat = 0, anchorLon = 0;
  // bunker 0 is intentionally the FARTHER one, bunker 1 the NEARER one — a distance-sorted
  // lookup would put the near one first and silently return its distance for index 0.
  const farBunker = [{ lat: 0, lon: 0.05 }, { lat: 0, lon: 0.051 }];
  const nearBunker = [{ lat: 0, lon: 0.001 }, { lat: 0, lon: 0.0011 }];
  const hole = { bunkers: [farBunker, nearBunker], hazards: [] };

  const distForIndex0 = selectedHazardDistance({ type: "bunker", index: 0 }, hole, anchorLat, anchorLon);
  const distForIndex1 = selectedHazardDistance({ type: "bunker", index: 1 }, hole, anchorLat, anchorLon);
  const directFar = hazardPolygonDistances(farBunker, anchorLat, anchorLon);
  const directNear = hazardPolygonDistances(nearBunker, anchorLat, anchorLon);

  check("selecting index 0 (the farther bunker) returns the farther bunker's own distance", distForIndex0.frontYards === directFar.frontYards);
  check("selecting index 1 (the nearer bunker) returns the nearer bunker's own distance", distForIndex1.frontYards === directNear.frontYards);
  check("the two indices really do return different distances (sanity check the fixture itself)", distForIndex0.frontYards !== distForIndex1.frontYards);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nALL CHECKS PASSED");
}
