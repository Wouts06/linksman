// Ported, unmodified-in-substance, from the equivalent functions already written and tested in
// src/App.jsx (haversineMeters, farthestVertexFrom, nearestVertexFrom, nearestHoleNumber-with-
// "both"-anchor) -- kept logically identical so a course imported through this offline pipeline
// behaves exactly like one fetched live through api/osm-holes.js would have.

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

export function farthestVertexFrom(lat, lon, points) {
  let best = null, bestDist = -Infinity;
  for (const p of points || []) {
    if (p == null || p.lat == null || p.lon == null) continue;
    const d = haversineMeters(lat, lon, p.lat, p.lon);
    if (d > bestDist) { bestDist = d; best = { lat: p.lat, lon: p.lon }; }
  }
  return best;
}

export function nearestVertexFrom(lat, lon, points) {
  let best = null, bestDist = Infinity;
  for (const p of points || []) {
    if (p == null || p.lat == null || p.lon == null) continue;
    const d = haversineMeters(lat, lon, p.lat, p.lon);
    if (d < bestDist) { bestDist = d; best = { lat: p.lat, lon: p.lon }; }
  }
  return best;
}

export function centroid(points) {
  if (!points.length) return null;
  const lat = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const lon = points.reduce((s, p) => s + p.lon, 0) / points.length;
  return { lat, lon };
}

// Standard ray-casting point-in-polygon test, (lat,lon) treated as (y,x) -- fine at golf-course
// scale (a few hundred meters across), no projection distortion worth worrying about.
export function pointInPolygon(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i].lat, xi = ring[i].lon, yj = ring[j].lat, xj = ring[j].lon;
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function holeCompleteness(h) {
  return [h.par, h.strokeIndex, h.yardageMeters, h.teeLat, h.greenLat].filter((v) => v != null).length;
}

// Same "both" anchor idea as nearestHoleNumber in App.jsx: compares a point against whichever of
// a hole's tee/green is nearer, so a mid-fairway bunker matches its own hole even when a
// neighboring hole's tee or green happens to be physically closer.
export function nearestHoleNumber(lat, lon, holes, anchor = "tee") {
  let best = null, bestDist = Infinity;
  for (const h of holes) {
    const candidates = anchor === "both"
      ? [[h.teeLat, h.teeLon], [h.greenLat, h.greenLon]]
      : [[anchor === "green" ? h.greenLat : h.teeLat, anchor === "green" ? h.greenLon : h.teeLon]];
    for (const [aLat, aLon] of candidates) {
      if (aLat == null || aLon == null) continue;
      const d = haversineMeters(lat, lon, aLat, aLon);
      if (d < bestDist) { bestDist = d; best = h.number; }
    }
  }
  return best;
}
