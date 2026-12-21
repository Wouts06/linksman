// Extracts golf course data (course listing + per-hole par/tee/green/bunker/hazard geometry)
// from a Geofabrik-style .osm.pbf regional extract, entirely offline -- no Overpass, no live API
// calls at all. Run once (or whenever you want fresh data); output is a plain JSON file ready to
// import into the app's own database. See README-golfdb.md for usage.
import { readOsmPbf } from "./pbf-osm-reader.mjs";
import { haversineMeters, farthestVertexFrom, nearestVertexFrom, centroid, pointInPolygon, holeCompleteness, nearestHoleNumber } from "./geo.mjs";
import { pathToFileURL } from "url";

// 14 Dec -- "fairway" added here (it was entirely missing from this set before, so a course's
// fairway shape was never collected by this offline pipeline at all, even though App.jsx's live
// path has drawn fairways since 5 Nov -- known, previously-unaddressed technical debt, fixed
// alongside the Durbanville bunker-attribution bug below since both land in the same places).
const GOLF_WAY_VALUES = new Set(["hole", "tee", "green", "bunker", "water_hazard", "lateral_water_hazard", "fairway"]);
const GOLF_NODE_VALUES = new Set(["tee", "green", "bunker"]); // "hole" is never a node in practice

// 14 Dec -- which golf=* values this pipeline will accept as a RELATION (multipolygon), mirroring
// api/osm-holes.js's GOLF_FILTERS relation entries exactly: green/bunker/water_hazard/
// lateral_water_hazard/fairway, but deliberately NOT hole or tee -- the live path never queries
// those as relations either, since a hole/tee doesn't need multi-way assembly in practice.
const GOLF_RELATION_VALUES = new Set(["green", "bunker", "water_hazard", "lateral_water_hazard", "fairway"]);

function isWanted(tags) {
  if (!tags) return false;
  if (tags.leisure === "golf_course") return true;
  if (tags.golf) return true;
  return false;
}

// 8 Nov -- some real-world courses are mapped on OSM as TWO (or more) separate
// `leisure=golf_course` ways instead of one (Metropolitan Golf Course, Cape Town, is the known
// real case: a 10-hole way and an 8-hole way, zero overlap). This pipeline used to build one
// `courseAnchors` entry per golf_course way/node with no merging at all, so a split course like
// that came out of extract.mjs as TWO separate importable courses -- confirmed by the user
// re-running the extractor and getting Metropolitan twice from "find courses near me" (which
// reads straight from this pipeline's output via the osm_courses table), while the live "search
// by name" flow showed it correctly merged into one, because THAT path already had this exact
// fix (combineMultiWayCourseResults in src/App.jsx, 6 Nov) -- this pipeline was just never given
// the equivalent. Mirrors that fix's name+proximity logic as closely as this pipeline's own
// anchor shape allows: same normalized-name grouping, same reasoning for why proximity clustering
// matters (a same-named "Municipal Golf Course" in a different city must never merge), same
// radius. Deliberately not reusing MULTI_WAY_MERGE_RADIUS_MILES's exact haversine() (that one
// returns miles; this pipeline's own haversineMeters from geo.mjs returns meters), so the radius
// is converted once below instead.
function normalizeCourseName(name) {
  return (name || "").trim().toLowerCase().replace(/\s+/g, " ");
}
const MULTI_WAY_MERGE_RADIUS_METERS = 3 * 1609.344; // same ~3 miles as App.jsx's live-path merge

function mergeMultiWayCourseAnchors(anchors) {
  // An anchor with no name (rare -- most leisure=golf_course elements are named) has nothing
  // safe to match against, so it's left alone, exactly like combineMultiWayCourseResults leaves
  // non-golf_course search results untouched.
  const named = anchors.filter((a) => a.name);
  const unnamed = anchors.filter((a) => !a.name);

  const byName = new Map();
  for (const a of named) {
    const key = normalizeCourseName(a.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(a);
  }

  const merged = [];
  for (const group of byName.values()) {
    if (group.length === 1) {
      merged.push(group[0]);
      continue;
    }
    // Cluster by proximity to each cluster's own first member -- a same-named course on the
    // other side of the country (or world) stays its own separate, un-merged anchor.
    const clusters = [];
    for (const a of group) {
      const cluster = clusters.find((c) => haversineMeters(c[0].lat, c[0].lon, a.lat, a.lon) <= MULTI_WAY_MERGE_RADIUS_METERS);
      if (cluster) cluster.push(a);
      else clusters.push([a]);
    }
    for (const cluster of clusters) {
      if (cluster.length === 1) {
        merged.push(cluster[0]);
        continue;
      }
      const c = centroid(cluster.map((a) => ({ lat: a.lat, lon: a.lon })));
      merged.push({
        id: cluster.map((a) => a.id).join("+"),
        name: cluster[0].name,
        polygons: cluster.flatMap((a) => a.polygons), // every member way's own polygon kept, so
        // point-in-polygon containment below still works against either half of the merged course
        lat: c.lat,
        lon: c.lon,
      });
    }
  }
  return [...merged, ...unnamed];
}

async function run(inputPath, outputPath) {
  console.log(`Pass 1/3: scanning ${inputPath} for golf-tagged nodes, ways, and relations...`);
  const taggedNodes = []; // {id, lat, lon, tags}
  const taggedWays = []; // {id, tags, refs}
  const wantedRelations = []; // {id, tags, members: [{type, ref, role}]}
  const neededNodeIds = new Set();
  const neededMemberWayIds = new Set();
  let totalNodes = 0, totalWays = 0, totalRelations = 0;
  const t0 = Date.now();

  await readOsmPbf(
    inputPath,
    (n) => {
      totalNodes++;
      if (isWanted(n.tags)) taggedNodes.push(n);
    },
    (w) => {
      totalWays++;
      if (isWanted(w.tags)) {
        taggedWays.push(w);
        for (const id of w.refs) neededNodeIds.add(id);
      }
    },
    // 14 Dec -- relations are read now (previously not at all -- see pbf-osm-reader.mjs). Only
    // the specific golf=* relation values the live path also fetches as relations are kept (see
    // GOLF_RELATION_VALUES above); every member way id a kept relation references is noted here
    // so pass 2 below can go find those ways even though they're very likely NOT individually
    // golf-tagged themselves (that's the normal/expected shape of a multipolygon: the relation
    // carries the tags, its member ways usually carry none).
    (r) => {
      totalRelations++;
      if (r.tags && r.tags.golf && GOLF_RELATION_VALUES.has(r.tags.golf)) {
        wantedRelations.push(r);
        for (const m of r.members) if (m.type === "way") neededMemberWayIds.add(m.ref);
      }
    }
  );
  console.log(`  scanned ${totalNodes.toLocaleString()} nodes, ${totalWays.toLocaleString()} ways, ${totalRelations.toLocaleString()} relations in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  found ${taggedNodes.length} tagged nodes, ${taggedWays.length} tagged ways, ${wantedRelations.length} wanted relation(s) (referencing ${neededMemberWayIds.size.toLocaleString()} member way(s)); need coordinates for ${neededNodeIds.size.toLocaleString()} way-member nodes so far`);

  // Pass 2/3 -- a relation's member ways are the one thing pass 1 above could never have picked
  // up via isWanted(), precisely because they're typically untagged plain ways (see the comment
  // on wantedRelations above). Re-scan ways once more, this time just to fetch the specific
  // member way ids pass 1 flagged as needed, regardless of their own tags, and fold their node
  // refs into the same neededNodeIds set so the coordinate-resolution pass below covers them too.
  // Skipped entirely (zero extra I/O) when no wanted relation was found, which is the common case
  // for a lightly-relation-mapped region.
  const memberWaysById = new Map();
  if (neededMemberWayIds.size) {
    console.log(`Pass 2/3: resolving ${neededMemberWayIds.size.toLocaleString()} relation member way(s)...`);
    await readOsmPbf(
      inputPath,
      () => {},
      (w) => {
        if (neededMemberWayIds.has(w.id)) {
          memberWaysById.set(w.id, w);
          for (const id of w.refs) neededNodeIds.add(id);
        }
      }
    );
    console.log(`  resolved ${memberWaysById.size.toLocaleString()} / ${neededMemberWayIds.size.toLocaleString()} relation member ways; need coordinates for ${neededNodeIds.size.toLocaleString()} nodes in total`);
  }

  console.log(`Pass 3/3: resolving coordinates for those ${neededNodeIds.size.toLocaleString()} nodes...`);
  const t1 = Date.now();
  const nodeLocations = new Map();
  for (const n of taggedNodes) if (neededNodeIds.has(n.id)) nodeLocations.set(n.id, { lat: n.lat, lon: n.lon });
  await readOsmPbf(
    inputPath,
    (n) => {
      if (neededNodeIds.has(n.id) && !nodeLocations.has(n.id)) nodeLocations.set(n.id, { lat: n.lat, lon: n.lon });
    },
    () => {}
  );
  console.log(`  resolved ${nodeLocations.size.toLocaleString()} / ${neededNodeIds.size.toLocaleString()} needed node coordinates in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  if (nodeLocations.size < neededNodeIds.size) {
    console.warn(`  WARNING: ${neededNodeIds.size - nodeLocations.size} referenced nodes were never found -- some way/relation geometry may be incomplete (normal if the extract's bbox clips a way at its edge).`);
  }

  // Resolve every tagged way's, and every relation member way's, full vertex geometry now that
  // we have the coordinates.
  for (const w of taggedWays) {
    w.geometry = w.refs.map((id) => nodeLocations.get(id)).filter(Boolean);
  }
  for (const w of memberWaysById.values()) {
    w.geometry = w.refs.map((id) => nodeLocations.get(id)).filter(Boolean);
  }

  // Build one synthetic "way-shaped" element per wanted relation -- mirrors
  // api/osm-holes.js's fetchFromPrimaryAPI relation handling exactly (see that file's longer
  // comment, 6 Nov relation round): concatenate the "outer"-role member ways' own geometry into
  // one flat array, falling back to every member way if none is explicitly tagged "outer" (some
  // mappers leave the role blank on a simple single-ring multipolygon). Emitting this as a plain
  // {tags, geometry} object, shape-compatible with a real tagged way, means every piece of
  // downstream code below (assignCourse, the bucket switch, the bunker/hazard/fairway collection)
  // needs zero changes to treat a relation-sourced bunker/hazard/green/fairway identically to a
  // plain-way one.
  const relationElements = [];
  for (const r of wantedRelations) {
    const outerIds = r.members.filter((m) => m.type === "way" && m.role === "outer").map((m) => m.ref);
    const idsToUse = outerIds.length ? outerIds : r.members.filter((m) => m.type === "way").map((m) => m.ref);
    const geometry = idsToUse.flatMap((id) => (memberWaysById.get(id) ? memberWaysById.get(id).geometry : []));
    if (!geometry.length) continue; // member ways weren't resolvable -- e.g. clipped at the extract's edge
    relationElements.push({ id: `relation/${r.id}`, tags: r.tags, geometry });
  }
  if (wantedRelations.length) {
    console.log(`  resolved ${relationElements.length} / ${wantedRelations.length} wanted relation(s) to real geometry`);
  }

  // --- Course anchors: leisure=golf_course ways (polygon, preferred) and nodes (point only) ---
  // `polygons` is an array (not a single `polygon`) specifically so a merged multi-way course
  // (see mergeMultiWayCourseAnchors below) can carry every member way's own ring forward --
  // point-in-polygon containment needs to check against whichever half of the course a given
  // element actually falls inside, not just the first one.
  let courseAnchors = [];
  for (const w of taggedWays) {
    if (w.tags.leisure !== "golf_course") continue;
    if (w.geometry.length < 3) continue; // not a usable ring
    const c = centroid(w.geometry);
    courseAnchors.push({ id: `way/${w.id}`, name: w.tags.name || null, polygons: [w.geometry], lat: c.lat, lon: c.lon });
  }
  for (const n of taggedNodes) {
    if (n.tags.leisure !== "golf_course") continue;
    courseAnchors.push({ id: `node/${n.id}`, name: n.tags.name || null, polygons: [], lat: n.lat, lon: n.lon });
  }
  const preMergeCount = courseAnchors.length;
  courseAnchors = mergeMultiWayCourseAnchors(courseAnchors);
  if (courseAnchors.length < preMergeCount) {
    console.log(`Merged ${preMergeCount} golf_course anchors down to ${courseAnchors.length} (same-named, nearby multi-way courses combined -- e.g. Metropolitan Golf Course's 10-hole + 8-hole ways)`);
  }
  console.log(`Found ${courseAnchors.length} golf_course anchors (${courseAnchors.filter((c) => c.polygons.length).length} with at least one mapped boundary, ${courseAnchors.filter((c) => !c.polygons.length).length} point-only)`);

  // --- Assign every golf=* element to the course anchor it belongs to ---
  // Relation-sourced elements (relationElements) are concatenated in here alongside plain tagged
  // ways -- same filter, since they're already shaped identically (see the comment above where
  // relationElements is built).
  const golfWayElements = [...taggedWays, ...relationElements].filter((w) => w.tags.golf && GOLF_WAY_VALUES.has(w.tags.golf) && w.geometry.length > 0);
  const golfNodeElements = taggedNodes.filter((n) => n.tags.golf && GOLF_NODE_VALUES.has(n.tags.golf));

  function assignCourse(lat, lon) {
    // Prefer actual polygon containment when a course has a mapped boundary -- checked against
    // EVERY polygon a (possibly merged, multi-way) anchor carries, since an element can fall
    // inside either half of a split course like Metropolitan's.
    for (const c of courseAnchors) {
      if (c.polygons.some((poly) => pointInPolygon(lat, lon, poly))) return c;
    }
    // Fall back to nearest course anchor by centroid distance (covers point-only anchors, and
    // any element that falls just outside an imperfectly-closed boundary).
    let best = null, bestDist = Infinity;
    for (const c of courseAnchors) {
      const d = haversineMeters(lat, lon, c.lat, c.lon);
      if (d < bestDist) { bestDist = d; best = c; }
    }
    // A sanity cap: don't assign an element to a course 5km+ away just because it's the
    // "closest" one in a sparsely-mapped area -- that's almost certainly not really part of it.
    return bestDist <= 5000 ? best : null;
  }

  const byCourse = new Map(); // anchor.id -> { anchor, holeWays: [], greenEls: [], bunkerEls: [], hazardEls: [], fairwayEls: [], teeEls: [] }
  function bucket(anchor) {
    if (!byCourse.has(anchor.id)) byCourse.set(anchor.id, { anchor, holeWays: [], greenEls: [], bunkerEls: [], hazardEls: [], fairwayEls: [], teeEls: [] });
    return byCourse.get(anchor.id);
  }
  for (const w of golfWayElements) {
    const c = centroid(w.geometry);
    const course = assignCourse(c.lat, c.lon);
    if (!course) continue;
    const b = bucket(course);
    if (w.tags.golf === "hole") b.holeWays.push(w);
    else if (w.tags.golf === "green") b.greenEls.push(w);
    else if (w.tags.golf === "bunker") b.bunkerEls.push(w);
    else if (w.tags.golf === "water_hazard" || w.tags.golf === "lateral_water_hazard") b.hazardEls.push(w);
    else if (w.tags.golf === "tee") b.teeEls.push(w);
    else if (w.tags.golf === "fairway") b.fairwayEls.push(w);
  }
  for (const n of golfNodeElements) {
    const course = assignCourse(n.lat, n.lon);
    if (!course) continue;
    const b = bucket(course);
    if (n.tags.golf === "tee") b.teeEls.push(n);
    else if (n.tags.golf === "green") b.greenEls.push({ tags: n.tags, geometry: [{ lat: n.lat, lon: n.lon }] });
    else if (n.tags.golf === "bunker") b.bunkerEls.push({ tags: n.tags, geometry: [{ lat: n.lat, lon: n.lon }] });
  }

  // --- Within each course, build holes and match green/bunker/hazard/tee elements to them ---
  // This section deliberately mirrors parseOSMHoleElements in src/App.jsx (hole building, green
  // polygon upgrade, "both"-anchor bunker/hazard matching) so an imported course behaves
  // identically to one fetched live. Tee-color detection (buildOSMTeeSets' richer per-color
  // tee-set logic) is intentionally NOT ported in this first pass -- real-world golf=tee
  // coverage is sparse enough (per the app's own existing comments) that it's a reasonable v1
  // scope cut; holes still carry a single teeLat/teeLon from the golf=hole way itself.
  const courses = [];
  for (const { anchor, holeWays, greenEls, bunkerEls, hazardEls, fairwayEls } of byCourse.values()) {
    if (holeWays.length === 0) continue; // a golf_course anchor with no mapped holes isn't useful to import

    const parsedByNumber = new Map();
    for (const w of holeWays) {
      const num = w.tags.ref ? Number(w.tags.ref) : null;
      if (num == null || Number.isNaN(num)) continue;
      let meters = 0;
      for (let i = 1; i < w.geometry.length; i++) meters += haversineMeters(w.geometry[i - 1].lat, w.geometry[i - 1].lon, w.geometry[i].lat, w.geometry[i].lon);
      const tee = w.geometry[0], green = w.geometry[w.geometry.length - 1];
      const h = {
        number: num,
        par: w.tags.par ? Number(w.tags.par) : null,
        strokeIndex: w.tags.handicap ? Number(w.tags.handicap) : null,
        yardageMeters: meters ? Math.round(meters) : null,
        teeLat: tee?.lat ?? null, teeLon: tee?.lon ?? null,
        greenLat: green?.lat ?? null, greenLon: green?.lon ?? null,
        greenPolygon: null, bunkers: null, hazards: null, fairways: null,
      };
      const existing = parsedByNumber.get(num);
      if (!existing || holeCompleteness(h) > holeCompleteness(existing)) parsedByNumber.set(num, h);
    }
    const holes = [...parsedByNumber.values()].sort((a, b) => a.number - b.number);
    if (!holes.length) continue;

    // green polygons
    const holesByNumber = new Map(holes.map((ho) => [ho.number, ho]));
    const greenByHole = new Map(); // num -> { geometry, fromRef, distanceToKnown }
    for (const el of greenEls) {
      const c = centroid(el.geometry);
      const hasRef = el.tags?.ref != null && el.tags.ref !== "";
      const num = hasRef ? Number(el.tags.ref) : nearestHoleNumber(c.lat, c.lon, holes, "green");
      if (num == null || Number.isNaN(num)) continue;
      // 21 Dec, second pass -- confirmed in the wild via a purpose-built debug scan of the real
      // extract: Stellenbosch hole 12's actual green (way/1186888453, ~1m from the hole's own known
      // point) was STILL losing the tie-break to the wrong ~930m-away De Zalze green, because the
      // old rule ("prefer whichever candidate has more vertices") has nothing to do with which one
      // is actually correct -- it was really just "prefer whichever happens to be more
      // finely-surveyed," and a wrong green can easily be more finely mapped than a right one. Now
      // prefers whichever non-ref candidate is actually CLOSER to the hole's own already-known green
      // point instead -- the same trusted reference point the sanity check below already uses.
      const targetHole = holesByNumber.get(num);
      const near = targetHole?.greenLat != null ? nearestVertexFrom(targetHole.greenLat, targetHole.greenLon, el.geometry) : null;
      const distanceToKnown = near ? haversineMeters(targetHole.greenLat, targetHole.greenLon, near.lat, near.lon) : Infinity;
      const existing = greenByHole.get(num);
      // an explicit ref match always outranks a guessed one; otherwise prefer whichever candidate
      // is closer to the hole's own known point
      if (!existing || (hasRef && !existing.fromRef) || (hasRef === existing.fromRef && distanceToKnown < existing.distanceToKnown)) {
        greenByHole.set(num, { geometry: el.geometry, fromRef: hasRef, distanceToKnown });
      }
    }
    // 21 Dec -- mirrors the identical fix in src/App.jsx's parseOSMHoleElements exactly (see that
    // file's longer comment): a green with no ref tag is matched to a hole purely by proximity
    // (nearestHoleNumber above), which is a guess -- confirmed in the wild on this very pipeline's
    // output: Stellenbosch Golf Club's hole 12 (its own golf=hole way already gives a sensible
    // ~478m tee-to-green, a normal par 5) was instead picking up a green ~930m from its own tee,
    // reported by the user as "a green on De Zalze golf course [a nearby course] a kilometer away."
    // A guessed match is only trusted if it lands within GREEN_MATCH_SANITY_METERS of the hole's
    // own already-known green point (from the golf=hole way's own authored linestring); otherwise
    // it's rejected and the hole keeps its original line-endpoint green instead of being silently
    // relocated by hundreds of metres. An explicit ref match is always trusted.
    // 21 Dec fix: comparing against `back` (farthestVertexFrom -- the far edge of the candidate
    // green) systematically overstates the gap for a genuinely correct match on a large/elongated
    // green -- confirmed in the wild: Stellenbosch's own hole 12 (a 478m par 5) kept its real green
    // rejected even after the De Zalze cross-course mismatch was fixed, because the hole's own
    // authored line ends nearer the green's front than its surveyed back edge, pushing the
    // farthest-vertex distance past 100m even though the polygon was the right one. Now compares
    // against `near` (nearestVertexFrom) instead -- the closest point on the candidate to the
    // hole's known point, not skewed by the green's size/shape; `back` is still what gets stored
    // as the display point once a match is trusted.
    const GREEN_MATCH_SANITY_METERS = 100;
    for (const h of holes) {
      const entry = greenByHole.get(h.number);
      if (!entry) continue;
      if (h.teeLat != null) {
        const back = farthestVertexFrom(h.teeLat, h.teeLon, entry.geometry);
        const near = nearestVertexFrom(h.greenLat, h.greenLon, entry.geometry);
        const trusted = back && near && (entry.fromRef || haversineMeters(h.greenLat, h.greenLon, near.lat, near.lon) <= GREEN_MATCH_SANITY_METERS);
        if (trusted) {
          h.greenPolygon = entry.geometry;
          h.greenLat = back.lat; h.greenLon = back.lon;
        }
      } else if (entry.fromRef) {
        h.greenPolygon = entry.geometry;
      }
    }

    // bunkers / hazards / fairways -- "show everything" (14 Dec), replacing the old per-hole
    // nearest-tee/green single-winner attribution (nearestHoleNumber(..., "both")) that used to
    // live here. This mirrors src/App.jsx's collectAllPolygons/7 Nov reversal exactly: per the OSM
    // wiki these features carry no parent-relation linking them to a specific hole at all, so
    // course membership by nearest-hole-match was always an inferred guess, not real data -- and
    // a bad guess, confirmed via a real user report (Durbanville Golf Club): the previous
    // single-winner scheme produced wildly uneven per-hole bunker counts (0 to 7+ per hole) for a
    // course whose bunkers, re-examined, were genuinely just unevenly distributed, with some
    // shared/boundary bunkers losing out to whichever neighboring hole's tee/green happened to be
    // marginally closer. Every hole in the course now gets the IDENTICAL full course-wide list of
    // every mapped bunker, hazard, and fairway -- consistent with every course imported through
    // this pipeline ever since 3 Nov behaving differently from the same course fetched live, which
    // is the whole point of this fix. hazardEls can contain both water_hazard and
    // lateral_water_hazard elements mixed together (see the bucket switch above) -- each element's
    // own tags.golf value decides its "kind" below, instead of the old code's hardcoded
    // "water_hazard" for everything (a secondary bug that silently lost the lateral/non-lateral
    // distinction for every lateral hazard ever imported).
    const allBunkers = bunkerEls.filter((el) => el.geometry && el.geometry.length).map((el) => el.geometry);
    const allFairways = fairwayEls.filter((el) => el.geometry && el.geometry.length).map((el) => el.geometry);
    const allHazards = hazardEls
      .filter((el) => el.geometry && el.geometry.length)
      .map((el) => ({ kind: el.tags && el.tags.golf === "lateral_water_hazard" ? "lateral_water_hazard" : "water_hazard", vertices: el.geometry }));

    // 15 Dec -- stored ONCE per course, not copied onto every hole. The "show everything" fix
    // above is correct behavior (every hole really does show the identical full course-wide list),
    // and in the live client path (src/App.jsx's collectAllPolygons) that's free: every hole just
    // points at the SAME array in memory. But this pipeline writes its result to disk with
    // JSON.stringify() below, which has no concept of a shared reference -- it inlines the full
    // list again at every hole that points to it. For an 18-hole course that's the full bunker/
    // hazard/fairway list repeated 18 times over, which is exactly what blew golf-courses.json up
    // from ~10MB (3 Nov) to ~270MB on a fresh 14 Dec regeneration and crashed the PHP import with
    // an out-of-memory kill (confirmed 15 Dec). Holes no longer carry their own bunkers/hazards/
    // fairways at all (they keep the bunkers: null, hazards: null, fairways: null they're
    // initialized with above, and are never reassigned) -- import-courses.php stores these three
    // lists alongside holes in data_json, course-geometry.php serves them back the same way, and
    // fetchCourseGeometryFromDB in src/App.jsx re-attaches them onto every hole client-side after
    // fetching, mirroring collectAllPolygons exactly. Net effect: identical behavior, ~26x smaller
    // golf-courses.json, and ~26x smaller course-geometry.php responses on every course load.
    courses.push({
      name: anchor.name || "Unnamed golf course",
      lat: anchor.lat, lon: anchor.lon,
      holeCount: holes.length,
      holes,
      bunkers: allBunkers,
      hazards: allHazards,
      fairways: allFairways,
    });
  }

  console.log(`\nBuilt ${courses.length} importable course(s) (had holes mapped) out of ${courseAnchors.length} golf_course anchors found.`);
  const fs = await import("fs");
  fs.writeFileSync(outputPath, JSON.stringify({ generatedAt: new Date().toISOString(), courses }, null, 2));
  console.log(`Wrote ${outputPath}`);
  return courses;
}

// 8 Nov -- guarded behind this import.meta.url check so extract.mjs can also be imported as a
// plain module (merge_anchors_test.mjs does this, to unit-test mergeMultiWayCourseAnchors
// directly) without immediately trying to parse process.argv and exit(1) for having no CLI args.
// Only runs the CLI/usage-check behavior when extract.mjs is itself the script node was invoked
// with -- an import from another file never matches this.
//
// REAL BUG, caught and fixed same day: the first version of this guard compared
// `import.meta.url` against the literal string `file://${process.argv[1]}` -- which works by
// coincidence on a POSIX path (`file:///home/you/extract.mjs`) but is wrong on Windows, where
// `process.argv[1]` is a backslash path with a drive letter (`C:\6 - Claude\...\extract.mjs`)
// while `import.meta.url` is a proper file:// URL (`file:///C:/6%20-%20Claude/.../extract.mjs` --
// forward slashes, a THIRD slash before the drive letter, and spaces percent-encoded). Those two
// strings can never be equal on Windows, so the guard was always false there -- the entire CLI
// body below silently never ran, on every invocation, regardless of filenames (exactly the "doing
// absolutely nothing" the user reported running this from `C:\6 - Claude\Linksman\scripts\golfdb`
// on their own Windows machine). `pathToFileURL()` (Node's own documented way to do this exact
// comparison portably, built for this -- see Node's "Determining the entry point" docs) builds
// the correct platform-specific URL from argv[1] instead of hand-rolling one, so this now works
// identically on Windows, macOS, and Linux.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath) {
    console.error("Usage: node extract.mjs <input.osm.pbf> [output.json]");
    process.exit(1);
  }
  run(inputPath, outputPath || "golf-courses.json").catch((e) => { console.error(e); process.exit(1); });
}

export { run, mergeMultiWayCourseAnchors, normalizeCourseName };
