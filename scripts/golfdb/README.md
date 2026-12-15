# Offline golf course data extraction

Pulls golf course data (name/location, plus every hole's par, stroke index, tee, green, bunkers,
and hazards) straight out of an OpenStreetMap regional data file -- no Overpass API, no live
third-party calls, nothing that can time out or rate-limit. Run it once, or re-run it whenever you
want fresher data (e.g. right after you finish mapping something on osm.org yourself).

## 1. Download the South Africa extract

Go to **https://download.geofabrik.de/africa/south-africa-latest.osm.pbf** and save it into this
`scripts/golfdb` folder. It's about 366 MB, so it'll take a few minutes depending on your
connection -- that's normal, it's a one-time download.

(If you ever want a different country/region instead, browse
https://download.geofabrik.de and pick the `.osm.pbf` link for the area you want.)

## 2. Install the one dependency

Open a terminal in this folder (`C:\6 - Claude\Linksman\scripts\golfdb`) and run:

```
npm install
```

This installs `pbf`, a small pure-JavaScript library with no native/C++ parts -- nothing else to
install, no build tools needed.

## 3. Run the extraction

```
node extract.mjs south-africa-latest.osm.pbf golf-courses.json
```

This reads the file in up to three quick passes (a third pass only runs if a relation/multipolygon
bunker, hazard, green, or fairway was found -- see below) and writes `golf-courses.json` next to
it. It prints progress as it goes (how many courses it found, how many of those actually had hole
data mapped). A full country file takes a few minutes on a normal laptop -- it's not fast, but it's
a one-time (or occasional) job, not something that needs to be quick.

Expect the course count to be modest -- only courses where OpenStreetMap volunteers have actually
mapped individual holes (not just the course's outline) will show up with hole data. That's the
same "not every course is mapped in this much detail" situation the live OSM lookup already had;
this just finds everything that *is* there, reliably, in one pass, instead of hoping a live API
call succeeds.

A course mapped on OpenStreetMap as more than one `leisure=golf_course` way (Metropolitan Golf
Course, Cape Town, is a known real example -- a 10-hole way and an 8-hole way, no overlap) is
automatically combined into a single importable course here, the same way the app's own live
"search by name" flow already does -- you'll see a `Merged N golf_course anchors down to M...`
line in the output if that happened. Run `node merge_anchors_test.mjs` in this folder any time to
re-check that logic in isolation (no `.osm.pbf` file needed).

### 14 Dec -- "show everything" + relation (multipolygon) support

A real report (Durbanville Golf Club -- bunkers missing/uneven across holes) traced back to two
gaps in this offline pipeline that the live in-app OSM lookup didn't have:

1. **Bunkers/hazards/fairways used to be attributed to a single "nearest" hole.** That scheme was
   dropped from the live path back on 7 Nov (per the user's own explicit request -- OSM gives these
   features no real per-hole ownership data, so guessing the nearest hole was always just a guess,
   and sometimes a bad one), but this offline extractor never got the same change. Every hole now
   gets the identical, full, course-wide list of every mapped bunker, hazard, and fairway, matching
   the live path exactly.
2. **OSM relations (multipolygons) were never read at all.** A bunker, hazard, green, or fairway
   mapped as a relation (a real, confirmed-in-the-wild case: a water hazard tagged
   `golf=water_hazard` + `type=multipolygon`) was completely invisible to every course this pipeline
   ever imported. Relation parsing was added to `pbf-osm-reader.mjs`, and `extract.mjs` now
   resolves a wanted relation's member way(s) the same way `api/osm-holes.js`'s live path already
   does (outer-role ways preferred, falling back to every member way).

Also fixed alongside these: `golf=fairway` was entirely missing from the set of way values this
pipeline collects (so no course imported through it ever had fairway data, a long-standing gap),
and every hazard used to be hard-coded as `"water_hazard"` regardless of its real tag, losing the
lateral/non-lateral distinction for every `golf=lateral_water_hazard` ever imported -- both are now
correct.

If you already imported courses before this fix, their bunker/hazard/fairway data is stale in the
same way Durbanville's was. Re-running the extractor and re-importing (steps 3+4 below, then
`import-courses.php`) refreshes all of them at once.

Run `node show_everything_relations_test.mjs` in this folder any time to re-check this fix against
a small, committed `.osm.pbf` test fixture (`relation_fixture.osm.pbf`, ~600 bytes, built with
Python's `pyosmium` library) -- no download needed.

### 15 Dec -- bunkers/hazards/fairways moved to once-per-course storage

A real re-import attempt after the 14 Dec fix above crashed `import-courses.php` outright (a bare
"HTTP ERROR 500" with no body, then `net::ERR_HTTP_RESPONSE_CODE_FAILURE` in the browser's
DevTools after only ~2 seconds). Root cause: "show everything" was implemented by copying the
full course-wide bunker/hazard/fairway list onto every individual hole -- fine in the live app
(src/App.jsx just points every hole at the same in-memory array), but this offline pipeline writes
its result to disk with `JSON.stringify()`, which has no concept of a shared reference and inlines
the full list again at every hole. For an 18-hole course that's the same list repeated 18 times,
which inflated a real-world `golf-courses.json` from ~10MB to ~270MB and crashed the PHP import
with what looks like an out-of-memory kill at the host's container/process level -- a harder limit
than raising PHP's own `memory_limit` can fix.

Fix: `bunkers`/`hazards`/`fairways` are now stored **once per course** in the output JSON (as
`course.bunkers`/`course.hazards`/`course.fairways`), not copied onto each hole. Behavior is
unchanged -- every hole still effectively shows the full course-wide list -- but the stored/
transferred JSON is back down to roughly its original size. `import-courses.php` stores these
three lists in `data_json` alongside `holes`; `course-geometry.php` serves them back the same way
(once, at the top level of its response); `src/App.jsx`'s `fetchCourseGeometryFromDB` re-attaches
them onto every hole client-side after fetching, mirroring `collectAllPolygons`'s identical
in-memory pattern for the live-OSM path. If you already have an old, bloated `golf-courses.json`
sitting around, just re-run step 3 below to regenerate it in the new, compact shape.

## 4. Send the result back

Once it finishes, send `golf-courses.json` back so the next step (importing it into the app's own
database) can happen. It should be a few hundred KB to a few MB -- much smaller than the input
file, since it's just the golf-relevant data (and, as of 15 Dec above, bunkers/hazards/fairways are
no longer duplicated per hole, so this holds even for a richly-mapped region).
