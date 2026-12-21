import React, { useState, useEffect, useMemo, useCallback, useRef, useId } from "react";
import { MapContainer, TileLayer, Marker, CircleMarker, Polygon, useMapEvents, useMap } from "react-leaflet";
import L from "leaflet";
import markerIcon2x from "leaflet/dist/images/marker-icon-2x.png";
import markerIcon from "leaflet/dist/images/marker-icon.png";
import markerShadow from "leaflet/dist/images/marker-shadow.png";

/* Vite/webpack break Leaflet's default marker icon URLs — point them at the bundled assets */
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

/* 6 Nov — leaflet-rotate gives Leaflet itself true bearing-aware rendering (pan, pinch-zoom,
   fitBounds, marker/polygon positions all computed WITH the rotation baked in), replacing the
   old approach of CSS-rotating a wrapper div around an otherwise-unrotated map. That old approach
   is what caused two real bugs users hit: corner gaps at non-90°-multiple bearings (fixed
   separately, see RotatedSurveyMap's own history) and, worse, inverted-feeling drag/pan — because
   Leaflet computed drag deltas from raw screen-space mouse/touch coordinates but then applied the
   resulting translation inside a DOM subtree that was ALREADY wrapped in a rotated ancestor, so
   the translation effectively got rotated a second time. leaflet-rotate avoids this entirely by
   making the map's own internal projection rotation-aware, so pan/zoom "just work" the way a
   person expects regardless of bearing.
   leaflet-rotate's bundle references the bare global `L` (classic Leaflet-plugin pattern — it
   assumes `L` was already loaded via a <script> tag) rather than importing leaflet itself. With
   ESM/Vite, `import L from "leaflet"` only creates a module-local binding, so `L` must be exposed
   on `window` BEFORE leaflet-rotate's own top-level code runs. Static imports in a module all
   execute before any of that module's own plain statements regardless of where a `window.L = L`
   assignment is written lexically relative to those imports, so a *dynamic* `import()` — deferred
   until this code actually runs — is required instead of a static import at the top of the file. */
window.L = L;
let leafletRotateReady = null;
function ensureLeafletRotate() {
  if (!leafletRotateReady) leafletRotateReady = import("leaflet-rotate");
  return leafletRotateReady;
}

/* ---------- design tokens ---------- */
const C = {
  ink: "#24261F",
  paper: "#F5F1E6",
  paper2: "#EDE7D6",
  fairway: "#1E3A2B",
  fairwayDark: "#152A20",
  turf: "#3F6B4A",
  turfLight: "#5C8A63",
  flag: "#B23A2E",
  brass: "#A98B4F",
  line: "#C9C2AC",
  white: "#FBF9F2",
  team1: "#1E3A2B",
  team2: "#7A4A1E",
  /* added 19 Aug for the round Stats drawer's "eagle" bar/tile — every other status color in
     the palette was already spoken for (flag=over-par, turf/fairway=under-par/good), so eagles
     (the rarest, best outcome) get their own accent rather than reusing brass or fairway and
     losing the distinction from birdie/par. */
  gold: "#C9A227",
};
const serif = 'Georgia, "Iowan Old Style", Cambria, "Times New Roman", serif';
const mono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const sans = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

/* ---------- storage helpers (browser localStorage) ---------- */
function loadKey(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
/* 21 Dec -- a second real data-loss bug, found after the pending-sync-outbox fix: this write can
   fail with QuotaExceededError (the browser's ~5-10MB per-origin localStorage cap), and that
   failure used to be swallowed entirely -- the caller (e.g. setCourses) still updated React state
   in memory, so the save LOOKED like it worked for the rest of that session, but nothing actually
   landed in localStorage. On the next app open, loadKey("golf:courses", ...) read the last value
   that DID persist -- silently missing whatever was added right before the quota was hit, exactly
   matching the user's report (an older course stayed, the newest one vanished). The real quota
   hog here is golf:osmHoleCache (see saveOSMCache below): it caches full hole/bunker/hazard/
   fairway/green-polygon geometry for every course ever looked up, with no cap, so it grows without
   bound while golf:courses/rounds/players stay small -- over weeks of use it can crowd out the
   quota entirely. Since that cache is pure, always-refetchable convenience data (unlike courses/
   rounds/players, which are irreplaceable), it's the one safe thing to clear to make room: on a
   failed write for any OTHER key, try dropping it and retrying once before giving up. Returns
   whether the value actually made it into localStorage, so a caller that truly cares can notice. */
function saveKey(key, value) {
  const payload = JSON.stringify(value);
  try {
    localStorage.setItem(key, payload);
    return true;
  } catch (e) {
    if (key !== "golf:osmHoleCache") {
      try {
        localStorage.removeItem("golf:osmHoleCache");
        localStorage.setItem(key, payload);
        console.warn("localStorage was full — cleared the course-lookup cache (golf:osmHoleCache) to make room for", key);
        return true;
      } catch (e2) {
        console.error("save failed even after clearing golf:osmHoleCache", key, e2);
        return false;
      }
    }
    console.error("save failed", key, e);
    return false;
  }
}

/* ---------- server sync (25 Sep) ----------
   The app's data used to live only in the browser's localStorage. It now also has an
   optional account layer: a small PHP API (see /linksman-api in the repo root, deployed
   separately to tarakona.co.za — NOT part of this Vite app's own build/deploy) backed by
   MySQL. localStorage stays the source of truth for rendering (every existing loadKey/
   saveKey call throughout the app is untouched), but when a user is logged in, the exact
   same golf:* values also get pushed to/pulled from the server, keyed to their account.
   Change this to wherever you actually upload the linksman-api folder on your hosting. */
const API_BASE = "https://tarakona.co.za/linksman-api";
/* the only data_key values the server accepts — must match $ALLOWED_KEYS in data.php */
const SYNCED_KEYS = ["courses", "players", "rounds", "settings", "mePlayerId", "rangefinderDefault"];

/* Shared rounds (15/16 Dec) — a SEPARATE backend + database from everything above, deployed as
   its own sibling folder on the same hosting account (no spare subdomain on this plan, and kept
   deliberately out of the main `linksman` database too — see linksman-rounds-api/schema.sql).
   Reuses the exact same login token every other API_BASE call already carries (this backend
   validates it against the main database's own sessions table), so there's no second login to
   build. v1 scope: stroke play only — see PlayTab's shared-round functions below. */
const ROUNDS_API_BASE = "https://tarakona.co.za/linksman-rounds-api";

/** Thin fetch wrapper for the shared-rounds endpoints — GET when no body, POST (JSON) otherwise.
    Throws with the server's own {error} message on a non-2xx response, so callers can show it
    directly rather than a generic "something went wrong." */
async function sharedRoundFetch(path, token, body) {
  const res = await fetch(`${ROUNDS_API_BASE}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Shared round request failed");
  return data;
}

/* 21 Dec — "pending sync" outbox, fixing a real data-loss bug: pushToServer below is
   fire-and-forget, so a push that fails (e.g. no signal standing on the course) used to just
   vanish — the local save was fine, but the NEXT time syncWithServer ran (every app open), its
   old "server always wins" rule would pull down the server's stale copy and overwrite the local
   change that had never actually made it up. Concretely: add a course at the course with no
   signal -> push silently fails -> next app open downloads the server's course list (missing the
   new course) and overwrites localStorage with it -> the course is gone from the device too, even
   though it was never erased locally. This outbox tracks which SYNCED_KEYS still have a push that
   hasn't been confirmed by the server, so syncWithServer can (a) retry them first, and (b) refuse
   to let a stale server pull clobber a key that's still unconfirmed, instead of silently losing it. */
const PENDING_SYNC_KEY = "golf:pendingSync";

/* Sends one key's current value to the server right now (awaited, unlike pushToServer) and
   reports whether it was actually accepted — used by both pushToServer (fire-and-forget case) and
   flushPendingSync (retry case) so there's one real implementation of "send this key," not two. */
async function sendKeyToServer(token, key, value) {
  const res = await fetch(`${API_BASE}/data.php`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ key, value }),
  });
  return res.ok;
}

/* Retries every key sitting in the pending-sync outbox (left there by a previous pushToServer
   call that failed). Returns the outbox as it stands AFTER retrying — i.e. only the keys that
   are STILL unconfirmed, which is exactly what syncWithServer needs to know before it's safe to
   let the server's copy overwrite localStorage. */
async function flushPendingSync(token) {
  const pending = loadKey(PENDING_SYNC_KEY, {});
  const keys = Object.keys(pending);
  if (!keys.length) return pending;
  for (const key of keys) {
    try {
      const ok = await sendKeyToServer(token, key, pending[key]);
      if (ok) delete pending[key];
    } catch {
      // still offline/unreachable — leave this key pending, try again next sync
    }
  }
  saveKey(PENDING_SYNC_KEY, pending);
  return pending;
}

/* Pulls this account's data from the server and writes it into localStorage under the
   matching golf:* keys, then pushes up anything that's only present locally (server has no row
   for that key yet — e.g. a brand-new account, or a key that predates this device's last sync).
   "Server wins" ONLY for a key with no unconfirmed local push outstanding — see the outbox note
   above for why a key still pending a retry must NOT be overwritten by the (necessarily stale,
   since this device's own latest change hasn't landed yet) server copy. Returns {ok:true} on
   success, or {ok:false, status} — status 401 means the token itself is bad/expired (caller
   should log out); any other failure (network down, server unreachable on the course, etc.) is
   NOT a reason to log someone out, so callers should just carry on with whatever's already in
   localStorage. */
async function syncWithServer(token) {
  try {
    const stillPending = await flushPendingSync(token);
    const res = await fetch(`${API_BASE}/data.php`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return { ok: false, status: res.status };
    const serverData = await res.json();
    const seedItems = [];
    SYNCED_KEYS.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(stillPending, key)) {
        // this device still has a change for this key that the server hasn't accepted yet —
        // keep the local value as authoritative rather than overwriting it with the server's
        // (necessarily older) copy. It'll be retried on the next sync.
        return;
      }
      const golfKey = `golf:${key}`;
      if (Object.prototype.hasOwnProperty.call(serverData, key)) {
        saveKey(golfKey, serverData[key]);
      } else {
        const local = loadKey(golfKey, undefined);
        const isEmpty = local == null || (Array.isArray(local) && local.length === 0);
        if (!isEmpty) seedItems.push({ key, value: local });
      }
    });
    if (seedItems.length) {
      await fetch(`${API_BASE}/data.php`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ items: seedItems }),
      });
    }
    return { ok: true };
  } catch (e) {
    console.error("server sync failed", e);
    return { ok: false, networkError: true };
  }
}

/* 21 Dec -- "sync diagnostics" (AccountModal). A read-only GET of the server's own current copy
   of this account's data, with NO local writes of any kind — deliberately separate from
   syncWithServer above, which always writes what it reads. Added after multiple rounds of
   client-side fixes (pending-sync outbox, localStorage quota eviction) still didn't resolve a
   user report of courses/rounds reverting, to turn an invisible "what actually happened" question
   into something directly inspectable: lets AccountModal show "what's on this device" next to
   "what the server has" side by side, so the next time this happens there's real evidence
   (does the server already have the missing data? does it not?) instead of another guess. */
async function fetchServerSnapshot(token) {
  const res = await fetch(`${API_BASE}/data.php`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Server responded ${res.status}`);
  return res.json();
}

/* Fire-and-forget push of one changed key to the server — called from the setCourses/
   setPlayers/etc. wrappers in App() right after they save to localStorage as usual. Marks the
   key as pending in the outbox BEFORE attempting the send (so a crash/kill mid-request still
   leaves a record of "this needs retrying"), and clears it again once the server actually
   confirms receipt. Silently no-ops when logged out (tokenRef.current is null); a failed send
   is NOT swallowed/forgotten any more (21 Dec fix) — it stays in the outbox and gets retried by
   the next syncWithServer call, which is also what now stops that next sync from overwriting
   this not-yet-confirmed value with the server's stale one. */
function pushToServer(tokenRef, key, value) {
  const token = tokenRef.current;
  if (!token) return;
  const pending = loadKey(PENDING_SYNC_KEY, {});
  pending[key] = value;
  saveKey(PENDING_SYNC_KEY, pending);
  sendKeyToServer(token, key, value)
    .then((ok) => {
      if (!ok) return;
      const current = loadKey(PENDING_SYNC_KEY, {});
      // only clear if nothing newer has queued for this key since we started sending
      if (JSON.stringify(current[key]) === JSON.stringify(value)) {
        delete current[key];
        saveKey(PENDING_SYNC_KEY, current);
      }
    })
    .catch((e) => console.error("background sync failed for", key, e));
}

/* ---------- golf math ---------- */
const uid = () => Math.random().toString(36).slice(2, 10);

function haversine(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}
function haversineMeters(lat1, lon1, lat2, lon2) {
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
function haversineYards(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  return haversineMeters(lat1, lon1, lat2, lon2) / 0.9144;
}

/* initial compass bearing (degrees, 0-360, clockwise from true north) from point 1 to point 2 —
   used by DriveMapModal's "rotate to line" toggle (16 Aug) to find the direction of the shot. */
function bearingDeg(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const toRad = (d) => (d * Math.PI) / 180;
  const phi1 = toRad(lat1), phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/* live GPS position — one shared watcher, only active while `active` is true */
function useLivePosition(active) {
  const [pos, setPos] = useState(null);
  useEffect(() => {
    if (!active || !navigator.geolocation) return;
    const id = navigator.geolocation.watchPosition(
      (p) => setPos({ lat: p.coords.latitude, lon: p.coords.longitude }),
      () => {},
      { enableHighAccuracy: true, maximumAge: 4000, timeout: 10000 }
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [active]);
  return pos;
}

/* live device compass heading, 0-360° clockwise from true/magnetic north — powers the wind
   indicator's "rotate as the phone turns" behavior. Two very different platform APIs:
   - iOS 13+ Safari: DeviceOrientationEvent.requestPermission() must be called from a user
     gesture before any orientation events fire at all; once granted, events carry a ready-to-use
     `webkitCompassHeading` (already a true-north compass bearing, no math needed).
   - Everyone else (Android Chrome, etc.): no JS-triggerable permission gate — events just fire
     (assuming the browser/OS-level motion-sensor permission is allowed). The dedicated
     'deviceorientationabsolute' event (or a plain 'deviceorientation' event with `absolute:
     true`) carries `alpha`, which increases counter-clockwise from the device's start position;
     converting to a compass bearing is `(360 - alpha) % 360`.
   **Fixed 11 Aug — real-device bug**: this originally only accepted `alpha` when the event was
   genuinely flagged absolute (`e.absolute === true` or a 'deviceorientationabsolute' event). A
   large, well-documented chunk of Android/Chrome devices — across many manufacturers, not one
   specific model — never fire a properly-flagged absolute event at all, even though the plain
   'deviceorientation' event's `alpha` is, in practice, still magnetometer-referenced on those
   devices. The strict check silently discarded every event on those devices, so `heading` never
   left `null` and the dial never rotated — indistinguishable, from the user's side, from the
   compass being broken. Now falls back to trusting plain (non-absolute) `alpha` values *until* a
   genuinely-absolute event shows up, at which point it switches over to the more trustworthy
   source and stops trusting the relative one.
   Known limitation: this doesn't compensate for screen rotation (landscape use) — fine for a
   golf app used portrait-in-hand, but heading would read off by 90°/180° in landscape. */
function useCompassHeading(active) {
  const [heading, setHeading] = useState(null);
  const [signal, setSignal] = useState("waiting"); // "waiting" | "receiving" | "stalled" — "stalled" surfaces a hint that no orientation events arrived at all (a different, deeper problem than the absolute-flag bug above)
  const [diagnostic, setDiagnostic] = useState(null); // extra info gathered once "stalled", to make the hint actionable instead of a dead end — see note below
  const needsIOSPermission = typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function";
  const [permission, setPermission] = useState(needsIOSPermission ? "prompt" : "granted");
  const gotAbsoluteRef = useRef(false);
  const gotAnyEventRef = useRef(false);

  // Real-world report (11 Aug, Samsung Galaxy S24 FE): the "stalled" hint above fired with truly
  // zero usable orientation events reaching the page — a different, deeper problem than the
  // absolute-flag bug this hook already works around. Chrome for Android doesn't gate
  // deviceorientation behind a JS-visible permission prompt the way iOS Safari does, so a silent
  // failure here can mean several very different things: (1) the browser isn't actually Chrome —
  // Samsung phones often route links through Samsung Internet even when the user thinks they're
  // "in Chrome" (share-sheet/notification links, or Samsung Internet set as the default handler);
  // (2) Chrome's per-site "Motion sensors" permission (chrome://settings/content/sensors, or the
  // site info/padlock icon → Permissions) is set to Block; (3) some Samsung One UI phones have a
  // system-wide Quick Panel "Sensors off" toggle that silently kills motion data for every app,
  // browser included. `navigator.permissions.query` for "accelerometer"/"magnetometer" is
  // Chrome-supported and can at least confirm case (2) directly instead of guessing.
  const isSamsungBrowser = typeof navigator !== "undefined" && /SamsungBrowser/i.test(navigator.userAgent || "");

  useEffect(() => {
    if (!active || permission !== "granted" || typeof window === "undefined") return;
    gotAbsoluteRef.current = false;
    gotAnyEventRef.current = false;
    setSignal("waiting");
    setDiagnostic(null);
    function handle(e) {
      let h = null;
      if (e.webkitCompassHeading != null) {
        h = e.webkitCompassHeading;
      } else if (e.alpha != null) {
        const isAbsoluteEvent = e.absolute === true || e.type === "deviceorientationabsolute";
        if (isAbsoluteEvent) {
          gotAbsoluteRef.current = true;
          h = (360 - e.alpha) % 360;
        } else if (!gotAbsoluteRef.current) {
          // fallback for devices that never send a genuinely-absolute event — see comment above
          h = (360 - e.alpha) % 360;
        }
      }
      // only counts as "signal" once we actually have a usable heading — some browsers (notably
      // headless/synthetic test environments, but plausibly some real ones too) fire an initial
      // orientation event with no alpha at all just to announce the API exists, which shouldn't
      // count as "the compass is working"
      if (h != null && !Number.isNaN(h)) {
        gotAnyEventRef.current = true;
        setSignal("receiving");
        setHeading(h);
      }
    }
    window.addEventListener("deviceorientationabsolute", handle, true);
    window.addEventListener("deviceorientation", handle, true);
    const stalledTimer = setTimeout(() => {
      if (gotAnyEventRef.current) return;
      setSignal("stalled");
      // best-effort: query() can throw/reject on browsers that don't recognize these permission
      // names at all (not just Chrome variants) — swallow and just skip the extra diagnostic
      Promise.all([
        navigator.permissions?.query?.({ name: "accelerometer" }).catch(() => null),
        navigator.permissions?.query?.({ name: "magnetometer" }).catch(() => null),
      ]).then(([accel, mag]) => {
        if (accel?.state === "denied" || mag?.state === "denied") setDiagnostic("permission-denied");
      }).catch(() => {});
    }, 5000);
    return () => {
      window.removeEventListener("deviceorientationabsolute", handle, true);
      window.removeEventListener("deviceorientation", handle, true);
      clearTimeout(stalledTimer);
    };
  }, [active, permission]);

  const requestPermission = useCallback(async () => {
    if (!needsIOSPermission) { setPermission("granted"); return; }
    try {
      const result = await DeviceOrientationEvent.requestPermission();
      setPermission(result === "granted" ? "granted" : "denied");
    } catch {
      setPermission("denied");
    }
  }, [needsIOSPermission]);

  return { heading, permission, needsIOSPermission, requestPermission, signal, diagnostic, isSamsungBrowser };
}

/* ---------- golf bag / club suggestion / voice caddy ---------- */
const CLUBS = ["Driver", "3 Wood", "5 Wood", "3 Hybrid", "4 Hybrid", "3 Iron", "4 Iron", "5 Iron", "6 Iron", "7 Iron", "8 Iron", "9 Iron", "PW", "GW", "SW", "LW", "Putter"];

/* Short display labels for the golf bag checklist ONLY — purely cosmetic, to keep that list
   compact on narrow screens. The canonical club name (CLUBS, above) is still what's stored,
   matched against CLUB_ALIASES for voice recognition, and shown everywhere else (scoring,
   history) — abbreviating here doesn't change what the voice caddy understands or what gets
   saved; "Hey Gaddy, 7 iron" still resolves to the same club whether its bag checkbox reads
   "7 Iron" or "7i". */
const CLUB_ABBREV = {
  "Driver": "Dr", "3 Wood": "3w", "5 Wood": "5w", "3 Hybrid": "3h", "4 Hybrid": "4h",
  "3 Iron": "3i", "4 Iron": "4i", "5 Iron": "5i", "6 Iron": "6i", "7 Iron": "7i", "8 Iron": "8i", "9 Iron": "9i",
  "PW": "PW", "GW": "GW", "SW": "SW", "LW": "LW", "Putter": "Pt",
};

/* spoken-word aliases → canonical club name, checked longest-phrase-first so "six iron" beats a bare "iron" */
const CLUB_ALIASES = {
  "driver": "Driver",
  "3 wood": "3 Wood", "three wood": "3 Wood",
  "5 wood": "5 Wood", "five wood": "5 Wood",
  "3 hybrid": "3 Hybrid", "three hybrid": "3 Hybrid",
  "4 hybrid": "4 Hybrid", "four hybrid": "4 Hybrid",
  "3 iron": "3 Iron", "three iron": "3 Iron",
  "4 iron": "4 Iron", "four iron": "4 Iron",
  "5 iron": "5 Iron", "five iron": "5 Iron",
  "6 iron": "6 Iron", "six iron": "6 Iron",
  "7 iron": "7 Iron", "seven iron": "7 Iron",
  "8 iron": "8 Iron", "eight iron": "8 Iron",
  "9 iron": "9 Iron", "nine iron": "9 Iron",
  "pitching wedge": "PW",
  "gap wedge": "GW",
  "sand wedge": "SW",
  "lob wedge": "LW",
  "putter": "Putter",
};
const CLUB_ALIAS_KEYS = Object.keys(CLUB_ALIASES).sort((a, b) => b.length - a.length);

function matchClubFromSpeech(transcript) {
  const t = (transcript || "").toLowerCase();
  for (const k of CLUB_ALIAS_KEYS) if (t.includes(k)) return CLUB_ALIASES[k];
  return null;
}
/* "Gaddy" is a pun on "caddy" that doesn't transcribe reliably for everyone — letting each
   user pick their own wake word (stored in golf:settings, see the App component) fixes that
   without hardcoding one spelling. Falls back to the original gaddy/caddy/caddie set when no
   custom word has been chosen, so existing behavior is unchanged for anyone who doesn't set one. */
const DEFAULT_WAKE_WORD_PATTERN = /gaddy|caddy|caddie/i;
function wakeWordRegex(customWord) {
  const w = (customWord || "").trim();
  if (!w) return DEFAULT_WAKE_WORD_PATTERN;
  const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // a typed name could contain regex-special characters
  return new RegExp(escaped, "i");
}
function heardWakeWord(transcript, customWord) {
  return wakeWordRegex(customWord).test(transcript || "");
}
/* "Hey Gaddy, record shot" (or "log/mark shot") — a separate command from naming a club,
   checked before club-matching so "record shot" alone (no club name) still does something. */
function heardRecordShotCommand(transcript) {
  const t = (transcript || "").toLowerCase();
  return /\b(record|log|mark)\s+(my\s+|this\s+)?shot\b/.test(t);
}
function speak(text) {
  if (typeof window === "undefined" || !window.speechSynthesis) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    window.speechSynthesis.speak(u);
  } catch {}
}

/* nearest hole to a GPS position, by green location — used to know which hole a voice command applies to */
function nearestHoleByPosition(holes, pos) {
  if (!pos) return null;
  let best = null, bestDist = Infinity;
  (holes || []).forEach((h) => {
    if (h.greenLat == null) return;
    const d = haversineYards(pos.lat, pos.lon, h.greenLat, h.greenLon);
    if (d != null && d < bestDist) { bestDist = d; best = h; }
  });
  return best;
}

/* closest-carry-distance club in a player's bag to the yardage remaining. Returns
   { primary, alt } (or null if no suggestion is possible) rather than a bare club name — see
   the "gap" logic below for why. Pass formatClubSuggestion() to turn the result into display
   text.

   opts.excludeDriver drops the Driver from consideration entirely (16 Aug, per user request:
   "For the second shot on a hole the Driver club should not be considered as an option for the
   suggested club for the next shot" — the driver only makes sense as a tee-shot club, so every
   call site suggesting a club for anything after the tee shot passes this).

   Gap logic (same request, same round): if the single closest-distance club actually carries
   5-7 meters (~5.5-7.7 yards) FARTHER than the remaining distance — a genuine in-between-clubs
   situation, not just ordinary rounding — this returns both that club ("toned down", i.e. less
   than a full swing) and the next-shorter club in the bag ("full", i.e. a complete swing) as
   two options, rather than silently picking one. Outside that narrow gap, or when there's no
   shorter club in the bag to offer as the alternative, `alt` is null and normal single-club
   behavior applies. */
function suggestClub(bag, remainingYards, opts = {}) {
  if (!bag || !bag.length || remainingYards == null) return null;
  let candidates = bag.filter((c) => c.club !== "Putter" && c.distanceYards);
  if (opts.excludeDriver) candidates = candidates.filter((c) => c.club !== "Driver");
  if (!candidates.length) return null;
  let best = null, bestDiff = Infinity;
  candidates.forEach((c) => {
    const diff = Math.abs(c.distanceYards - remainingYards);
    if (diff < bestDiff) { bestDiff = diff; best = c; }
  });
  if (!best) return null;
  const overshoot = best.distanceYards - remainingYards;
  const GAP_MIN_YD = 5 / 0.9144, GAP_MAX_YD = 7 / 0.9144; // 5-7 meters, converted to yards
  if (overshoot >= GAP_MIN_YD && overshoot <= GAP_MAX_YD) {
    const shorter = candidates
      .filter((c) => c.distanceYards < best.distanceYards)
      .sort((a, b) => b.distanceYards - a.distanceYards)[0]; // the next-longest of the shorter clubs
    if (shorter) return { primary: best.club, alt: shorter.club };
  }
  return { primary: best.club, alt: null };
}
/* turns a suggestClub() result into display/spoken text — a single club name normally, or
   "Toned down X or Full Y" when the gap logic above found a genuine in-between-clubs situation.
   abbreviate uses CLUB_ABBREV (e.g. "7i") for compact UI slots; full names otherwise. */
function formatClubSuggestion(sugg, { abbreviate } = {}) {
  if (!sugg) return null;
  const name = (c) => (abbreviate ? CLUB_ABBREV[c] || c : c);
  return sugg.alt ? `Toned down ${name(sugg.primary)} or Full ${name(sugg.alt)}` : name(sugg.primary);
}

/* always-listening "Hey Gaddy" voice caddy — wake word + a club name or "record shot" command,
   active only while `active` is true.
   onCommand(kind, payload, transcript) fires for every utterance that contains the wake word,
   with kind one of:
     "club"       — payload is the matched club name, e.g. "6 Iron"
     "recordShot" — "record/log/mark shot" heard, no club named
     "unmatched"  — wake word heard but nothing after it was recognized as a club or command.
     "error"      — the recognizer itself reported an error (payload is its `.error` string,
                    e.g. "network", "not-allowed", "no-speech") — see note below.
   Reporting "unmatched" (rather than silently doing nothing) is deliberate: earlier versions
   only ever called back on a successful club match, so a mis-transcribed or unsupported phrase
   looked identical to the mic simply not picking anything up — genuinely confusing to debug from
   the outside. Surfacing every wake-word-containing transcript, matched or not, lets the on-screen
   voiceMsg show exactly what the recognizer heard, so misfires are visible instead of silent.
   Surfacing "error" closes the other gap: some Chromium-based browsers (Brave is the known one)
   ship the SpeechRecognition API but don't wire it up to a working speech-recognition backend —
   the mic starts (so it looks like it's listening) but recognition silently never produces a
   result. Previously errors were swallowed entirely (`rec.onerror = () => {}`), which looked
   identical to "just isn't hearing you" — the actual bug this was reported as. Now a persistent
   error gets surfaced (throttled to at most once every few seconds, since continuous mode
   auto-restarts after an error and a browser that can never succeed would otherwise spam this
   on every restart). */
function useVoiceCaddy(active, onCommand, wakeWord) {
  const recRef = useRef(null);
  const activeRef = useRef(active);
  const wakeWordRef = useRef(wakeWord);
  useEffect(() => { activeRef.current = active; }, [active]);
  useEffect(() => { wakeWordRef.current = wakeWord; }, [wakeWord]); // read live so a mid-round rename takes effect without toggling voice caddy off/on
  useEffect(() => {
    if (!active) return;
    const SR = (typeof window !== "undefined") && (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SR) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = "en-US";
    let lastErrorAt = 0;
    rec.onresult = (e) => {
      const transcript = e.results[e.results.length - 1][0].transcript;
      if (!heardWakeWord(transcript, wakeWordRef.current)) return;
      if (heardRecordShotCommand(transcript)) { onCommand("recordShot", null, transcript); return; }
      const club = matchClubFromSpeech(transcript);
      if (club) { onCommand("club", club, transcript); return; }
      onCommand("unmatched", null, transcript);
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return; // routine, not worth surfacing
      const now = Date.now();
      if (now - lastErrorAt < 8000) return; // throttle — continuous mode retries fast on a hard failure
      lastErrorAt = now;
      onCommand("error", e.error, "");
    };
    rec.onend = () => { if (activeRef.current) { try { rec.start(); } catch {} } };
    recRef.current = rec;
    try { rec.start(); } catch {}
    return () => { try { rec.onend = null; rec.stop(); } catch {} };
  }, [active]);
}
function voiceSupported() {
  return typeof window !== "undefined" && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/* ---------- automatic shot-stop detection ----------
   Heuristic: while a player carries their phone, GPS sits roughly still at the tee (or wherever
   their last shot was marked), then moves as they walk/ride toward their ball, then goes roughly
   still again once they arrive. "Moved away far enough, then stayed put for a few seconds" is
   treated as "you've probably reached your ball" and offered up as a one-tap prompt to mark a
   shot there, instead of requiring a manual "Mark drive" tap every time.
   This can only sense the phone carrier's own movement — it has no way to know when a different
   player in the group hits their shot — so it's intentionally scoped to whichever player is
   marked ⭐ "you" only. Other players' shots still get marked by hand, same as before.
   The detection logic is a pure function (shotDetectorStep) with no side effects, kept separate
   from the React hook so it can be unit tested with synthetic GPS sample sequences — genuinely
   useful here since this sandbox has no way to test against a real phone's GPS. The three
   constants below are the only tuning knobs; if real-world testing shows too many/few prompts,
   these are what to adjust first. */
const SHOT_MOVE_AWAY_YARDS = 25;  // must get at least this far from the anchor to count as "walking to the ball"
const SHOT_STOP_RADIUS_YARDS = 8; // consecutive samples must stay within this radius of each other to count as "stopped"
const SHOT_STOP_WINDOW_MS = 6000; // …for at least this many milliseconds before we treat it as arrived

function shotDetectorInit(anchor) {
  return { anchor, movedAway: false, stillSince: null, stillAt: null, fired: false, stoppedAt: null };
}

function shotDetectorStep(state, sample) {
  if (!state || !state.anchor || state.fired) return state;
  const distFromAnchor = haversineYards(state.anchor.lat, state.anchor.lon, sample.lat, sample.lon);
  if (distFromAnchor == null) return state;

  if (!state.movedAway) {
    if (distFromAnchor >= SHOT_MOVE_AWAY_YARDS) {
      return { ...state, movedAway: true, stillSince: sample.t, stillAt: sample };
    }
    return state;
  }

  if (!state.stillAt) return { ...state, stillSince: sample.t, stillAt: sample };
  const distFromStill = haversineYards(state.stillAt.lat, state.stillAt.lon, sample.lat, sample.lon);
  if (distFromStill != null && distFromStill > SHOT_STOP_RADIUS_YARDS) {
    // still moving — restart the "have we stopped" window from this new spot
    return { ...state, stillSince: sample.t, stillAt: sample };
  }
  if (sample.t - state.stillSince >= SHOT_STOP_WINDOW_MS) {
    return { ...state, fired: true, stoppedAt: { lat: sample.lat, lon: sample.lon } };
  }
  return state;
}

/* thin React wrapper around the pure reducer above — feeds live GPS samples in, exposes
   whether a "stopped after moving" event has fired, and a reset() to start watching again
   from a new anchor point (called once a shot is marked, or the tracked hole changes). */
function useShotStopDetector(active, livePos, anchor) {
  const anchorKey = anchor ? `${anchor.lat.toFixed(6)},${anchor.lon.toFixed(6)}` : null;
  const [state, setState] = useState(() => shotDetectorInit(anchor));
  const lastAnchorKeyRef = useRef(anchorKey);
  useEffect(() => {
    if (anchorKey !== lastAnchorKeyRef.current) {
      lastAnchorKeyRef.current = anchorKey;
      setState(shotDetectorInit(anchor));
    }
  }, [anchorKey]);
  useEffect(() => {
    if (!active || !livePos || !anchor) return;
    setState((prev) => shotDetectorStep(prev, { lat: livePos.lat, lon: livePos.lon, t: Date.now() }));
  }, [active, livePos?.lat, livePos?.lon, anchor]);
  function reset() { lastAnchorKeyRef.current = anchorKey; setState(shotDetectorInit(anchor)); }
  return { fired: !!state.fired, stoppedAt: state.stoppedAt, reset };
}

/* localStorage key for the round currently being scored — persisted continuously so an
   accidental tab/app close doesn't lose an in-progress round (only while actively scoring;
   the setup screen and finished rounds never persist here). */
const ACTIVE_ROUND_KEY = "golf:activeRound";

/* local cache of Overpass hole lookups, keyed by the OSM place's stable id — once a course's
   hole data has been fetched successfully (from any browser tab, ever), re-selecting it in a
   search is instant and needs no network call at all. Genuinely-empty results are cached too
   (so an unmapped course doesn't get re-queried every time), but real failures never are. */
function osmCacheKey(candidate) {
  return candidate.osmType && candidate.osmId != null ? `${candidate.osmType}:${candidate.osmId}` : `latlon:${candidate.lat},${candidate.lon}`;
}
function loadOSMCache() { return loadKey("golf:osmHoleCache", {}); }
/* 21 Dec -- capped at the 60 most recently-cached entries. This cache has no natural size limit
   (every course ever looked up stays in it forever, full hole/bunker/hazard/fairway/green
   geometry and all) and was found to be the thing actually filling up localStorage's per-origin
   quota over weeks of use, causing saveKey("golf:courses", ...) to fail silently and "lose" a
   newly-added course (see saveKey's own comment for the full story). Evicting the oldest entries
   here, proactively, on every write means a heavy user hits this cap long before they'd ever hit
   the browser's real quota ceiling -- the saveKey fallback (drop this cache entirely and retry)
   is now a last resort, not the normal path. */
function saveOSMCache(cache) {
  const entries = Object.entries(cache);
  if (entries.length > 60) {
    entries.sort((a, b) => (b[1]?.cachedAt || 0) - (a[1]?.cachedAt || 0));
    cache = Object.fromEntries(entries.slice(0, 60));
  }
  saveKey("golf:osmHoleCache", cache);
}

/* OpenStreetMap: Nominatim for course search, Overpass for hole geometry/par/yardage.
   Both calls go through this app's own /api/* serverless functions (see api/osm-search.js and
   api/osm-holes.js) rather than hitting nominatim.openstreetmap.org / overpass-api.de directly
   from the browser. Reason: browser JS can never set a custom User-Agent header (a hard browser
   restriction), and unidentified requests from generic *.vercel.app/*.netlify.app domains are
   known to get rate-limited/blocked by these services' anti-abuse systems more aggressively than
   an identified server-side client. The serverless functions send a real User-Agent and make
   these same-origin requests as far as the browser is concerned. */
async function searchOSMCourses(query) {
  const url = `/api/osm-search?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 15000);
  if (!res.ok) throw new Error("Course search failed");
  const data = await res.json();
  const results = data.map((d) => ({
    osmType: d.osm_type,
    osmId: d.osm_id,
    // Nominatim's jsonv2 "type" field (not to be confused with osmType, which is node/way/
    // relation) — "golf_course" for an actual course result, something else (a road, a museum,
    // a city — see combineMultiWayCourseResults below) for anything that just matched the search
    // text. Only used to decide what's eligible to merge; existing callers that only read
    // name/displayName/lat/lon/boundingbox/osmType/osmId are unaffected by this extra field.
    type: d.type,
    name: (d.display_name || "").split(",")[0],
    displayName: d.display_name,
    lat: Number(d.lat),
    lon: Number(d.lon),
    boundingbox: d.boundingbox ? d.boundingbox.map(Number) : null, // [south, north, west, east]
  }));
  return combineMultiWayCourseResults(results);
}

/* 6 Nov — some real-world courses are mapped on OSM as TWO (or more) separate
   `leisure=golf_course` ways instead of one (found on Metropolitan Golf Course, Cape Town: a
   front-ish way with 10 holes and a back-ish way with 8, zero overlap, 18 total). Nominatim
   returns each as its own same-named search result, with its OWN tight bounding box (no padding)
   — so picking just one in the UI used to only pull in the holes physically inside THAT way's
   footprint, silently losing the rest of the course. The user asked for this to "just work" even
   when the location-based "Find courses near me" flow (which already avoids this, via its own
   generous fixed bbox padding — see searchOSMNearby) isn't used or isn't available.
   This merges same-named, geographically-close golf_course results into a single combined
   candidate whose boundingbox is the union of every member's own box, padded — and ALSO pads
   every single, un-merged golf_course result's own box the same way (added same day, second
   round): real course features routinely sit just outside the mapped `leisure=golf_course`
   polygon's own tight boundary, not just across a multi-way split. Confirmed directly on this
   same course: a water hazard the user had just mapped (and a green-side bunker, separately) were
   BOTH found to be physically outside the course way's own bounding box — a 300m pad (this fix's
   first version) still missed the water hazard; widening to ~650m found it. That wider box is
   what actually matters — api/osm-holes.js tries OSM's primary API against the given bbox FIRST
   (see that file), and that path doesn't care about osmType/osmId at all, so a wide-enough box
   alone is enough to pull in every hole/bunker/hazard near the course, merged or not, in one
   request; the kept osmType/osmId (the first/largest member's own) only matters for that file's
   Overpass `map_to_area` fallback, if the primary API bbox path ever comes back empty.
   Deliberately scoped to type === "golf_course" results only (Nominatim's own "type" field, see
   searchOSMCourses above) — an unrelated same-named result (a road, a town) must never merge in
   or get a course-sized pad, and the MERGE itself is deliberately gated on proximity (members
   within ~3 miles of the first one in the group) so two different real courses that happen to
   share a generic name (e.g. "Municipal Golf Course") in different cities don't get merged into
   one nonsensical combined candidate — the padding alone (650m) is far too small to risk that on
   its own, courses just aren't usually that close together. */
function normalizeCourseName(name) {
  return (name || "").trim().toLowerCase().replace(/\s+/g, " ");
}
const MULTI_WAY_MERGE_RADIUS_MILES = 3; // a single course is never remotely this big
const COURSE_BBOX_PAD_DEG = 0.006; // ~650m — see the comment above for how this was tuned
function padBoundingBox([south, north, west, east], padDeg) {
  return [south - padDeg, north + padDeg, west - padDeg, east + padDeg];
}
function combineMultiWayCourseResults(results) {
  const golfCourses = results.filter((r) => r.type === "golf_course" && r.boundingbox);
  const others = results.filter((r) => !(r.type === "golf_course" && r.boundingbox));

  const byName = new Map(); // normalized name -> array of same-named candidates, in order
  golfCourses.forEach((r) => {
    const key = normalizeCourseName(r.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(r);
  });

  const merged = [];
  byName.forEach((group) => {
    if (group.length === 1) {
      merged.push({ ...group[0], boundingbox: padBoundingBox(group[0].boundingbox, COURSE_BBOX_PAD_DEG) });
      return;
    }
    // Cluster by proximity to the group's own first member, rather than assuming every
    // same-named result belongs together — a same-named course on the other side of the country
    // (or world) must stay a separate, un-merged result.
    const clusters = [];
    group.forEach((r) => {
      const cluster = clusters.find((c) => haversine(c[0].lat, c[0].lon, r.lat, r.lon) <= MULTI_WAY_MERGE_RADIUS_MILES);
      if (cluster) cluster.push(r);
      else clusters.push([r]);
    });
    clusters.forEach((cluster) => {
      if (cluster.length === 1) {
        merged.push({ ...cluster[0], boundingbox: padBoundingBox(cluster[0].boundingbox, COURSE_BBOX_PAD_DEG) });
        return;
      }
      const south = Math.min(...cluster.map((c) => c.boundingbox[0]));
      const north = Math.max(...cluster.map((c) => c.boundingbox[1]));
      const west = Math.min(...cluster.map((c) => c.boundingbox[2]));
      const east = Math.max(...cluster.map((c) => c.boundingbox[3]));
      const primary = cluster[0]; // only used as the map_to_area fallback's reference — see comment above
      merged.push({
        ...primary,
        displayName: `${primary.displayName} (${cluster.length} mapped sections combined)`,
        boundingbox: padBoundingBox([south, north, west, east], COURSE_BBOX_PAD_DEG),
      });
    });
  });

  return [...merged, ...others];
}

/* rating/slope auto-fill (19 Aug) — GolfCourseAPI lookup by name, proxied server-side (see
   api/course-rating.js) so the account's API key never reaches the browser. Fired alongside the
   OSM hole lookup whenever a course is picked (see pickOSMResult) — best-effort and silent on
   any failure (network, no match, key not configured yet): a missing/failed rating lookup should
   never block adding a course, the Rating/Slope fields just stay exactly as manually-editable as
   they always were. Returns the single most relevant match (GolfCourseAPI returns results
   ranked by relevance) or null. */
async function lookupCourseRating(query) {
  try {
    const res = await fetchWithTimeout(`/api/course-rating?q=${encodeURIComponent(query)}`, { headers: { Accept: "application/json" } }, 10000);
    if (!res.ok) return null;
    const data = await res.json();
    return data && Array.isArray(data.courses) && data.courses.length ? data.courses[0] : null;
  } catch (e) {
    return null;
  }
}

/* matches a GolfCourseAPI tee_name (e.g. "White Re-Rate 1", "Blue/Red (w)", "Yellow") against
   one of our own TEE_PRESETS colors, for lining up which of a course's several rated tees
   corresponds to which color the app already knows about. Strips the "(w)" gender marker and
   "Re-Rate N" revision suffix real rating data commonly carries, then requires a whole-word match
   so e.g. "Blue/Red" doesn't falsely match plain "Red" (that combined tee is a genuinely
   different, unrelated set of markers on the course, not a Red variant). */
function matchTeePreset(apiTeeName) {
  const cleaned = String(apiTeeName || "").toLowerCase().replace(/\(w\)/g, "").replace(/re-rate\s*\d*/g, "").trim();
  // a combined tee like "Blue/Red" is a genuinely distinct set of markers, not a variant of
  // either color alone — without this guard, \bblue\b matches inside "blue/red" too (the "/" is
  // a non-word character, same as a space, so it still counts as a word boundary), which would
  // wrongly fold a combo tee's rating into the plain "Blue" tee's slot. Confirmed against
  // Steenberg Golf Club's real API response (19 Aug), which has exactly this "Blue/Red" tee.
  if (cleaned.includes("/")) return undefined;
  return TEE_PRESETS.find((p) => new RegExp(`\\b${p.name.toLowerCase()}\\b`).test(cleaned));
}

/* "Find courses near me" — Overpass direct geographic search (leisure=golf_course within a
   radius), as an alternative to searching by name. Returns candidates in the same shape
   searchOSMCourses does (including a boundingbox), so callers can feed a result straight into
   the existing pickOSMResult() flow — that's what actually fetches + caches the hole-by-hole
   data for later use, exactly like a name-search result does. */
async function searchOSMNearby(lat, lon, radiusMeters) {
  const url = `/api/osm-nearby?lat=${lat}&lon=${lon}&radius=${radiusMeters}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 20000);
  if (!res.ok) throw new Error("Nearby course search failed");
  const data = await res.json();
  const elements = (data && data.elements) || [];
  return elements
    .map((el) => {
      const elLat = el.lat ?? el.center?.lat;
      const elLon = el.lon ?? el.center?.lon;
      if (elLat == null || elLon == null) return null;
      const name = (el.tags && el.tags.name) || "Unnamed golf course";
      // Overpass's `out center;` gives a single point, not a real bounding box — golf courses
      // are rarely more than ~3km across, so a generous fixed pad around the center comfortably
      // covers the whole course for the subsequent hole-by-hole lookup.
      const latPad = 0.02;
      const lonPad = 0.02 / Math.max(Math.cos((elLat * Math.PI) / 180), 0.15);
      return {
        osmType: el.type,
        osmId: el.id,
        name,
        displayName: name,
        lat: elLat,
        lon: elLon,
        distanceMi: haversine(lat, lon, elLat, elLon),
        boundingbox: [elLat - latPad, elLat + latPad, elLon - lonPad, elLon + lonPad],
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.distanceMi - b.distanceMi)
    .slice(0, 20);
}

/* Offline-imported golf course data (3 Nov, reliability round) — see scripts/golfdb/README.md
   for how this gets populated. Public Overpass mirrors turned out to be too unreliable to depend
   on at request time (frequent timeouts/502s even across 3 mirrors), so courses are now imported
   ahead of time from a Geofabrik OSM extract into this app's own database (osm_courses table),
   served by linksman-api/nearby-courses.php and course-geometry.php. These are tried FIRST
   wherever a course might be in the imported region (South Africa, to start) since it's our own
   server with no rate limits and no mirror to fail — the live OSM path below (searchOSMNearby/
   fetchOSMHoles) remains the fallback for anything outside the imported dataset, or for courses
   not yet covered by it. A "not found" result from either of these (404, or an empty list) is a
   normal, expected outcome, not a failure — it just means "try the live OSM path instead." */
async function fetchNearbyCoursesFromDB(lat, lon, radiusMeters) {
  const url = `${API_BASE}/nearby-courses.php?lat=${lat}&lon=${lon}&radius=${radiusMeters}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000);
  if (!res.ok) throw new Error("Nearby course search failed");
  const data = await res.json();
  return (data.courses || []).map((c) => {
    // same generous fixed pad searchOSMNearby uses for its center-point-only Overpass results —
    // harmless here (course-geometry.php looks this candidate up by dbId, not by boundingbox),
    // kept only so a candidate from this path still looks exactly like one from the live path to
    // any other code that might inspect .boundingbox.
    const latPad = 0.02;
    const lonPad = 0.02 / Math.max(Math.cos((c.lat * Math.PI) / 180), 0.15);
    return {
      dbId: c.id,
      osmType: null,
      osmId: null,
      name: c.name,
      displayName: c.name,
      lat: c.lat,
      lon: c.lon,
      distanceMi: haversine(lat, lon, c.lat, c.lon),
      boundingbox: [c.lat - latPad, c.lat + latPad, c.lon - lonPad, c.lon + lonPad],
    };
  });
}

/* Returns { holes, teeSets } exactly like fetchOSMHoles below (so callers can treat the two
   interchangeably), or null when this course isn't in the imported dataset yet — never throws
   for that case, only for a genuine network/server failure. teeSets is always [] here: the
   offline extractor doesn't do colour-tagged tee-box detection (scripts/golfdb/extract.mjs,
   documented v1 scope cut) — applyOSMHoles already treats an empty teeSets list as the normal
   "no colour-coded tee boxes found" case, same as most live-OSM courses show today anyway.
   Looks up by dbId when the candidate came from fetchNearbyCoursesFromDB (exact row); otherwise
   (a name-search/live-nearby result, which only has a location) looks up by lat/lon — a ~1.5km
   match radius server-side is tight enough to only match the same course, not a different one
   nearby (see course-geometry.php). */
async function fetchCourseGeometryFromDB(candidate) {
  const params = new URLSearchParams();
  if (candidate?.dbId != null) {
    params.set("id", String(candidate.dbId));
  } else if (candidate?.lat != null && candidate?.lon != null) {
    params.set("lat", String(candidate.lat));
    params.set("lon", String(candidate.lon));
  } else {
    return null;
  }
  const url = `${API_BASE}/course-geometry.php?${params.toString()}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Course geometry lookup failed");
  const data = await res.json();
  const holes = data.holes || [];
  // 15 Dec -- bunkers/hazards/fairways now arrive ONCE at the top level of this response, not
  // duplicated onto every hole (see course-geometry.php's 15 Dec comment for why: the old
  // per-hole duplication was harmless in memory but made both golf-courses.json and this
  // endpoint's own response ~26x bigger than necessary once serialized to JSON). Re-attach the
  // same shared arrays onto every hole here, mirroring collectAllPolygons's identical pattern for
  // the live-OSM path below, so every downstream consumer (applyOSMHoles, HoleViewModal,
  // HoleDiagramVector, etc.) still sees hole.bunkers/.hazards/.fairways populated exactly as
  // before -- this is a pure transport optimization, not a behavior change.
  const bunkers = data.bunkers && data.bunkers.length ? data.bunkers : null;
  const hazards = data.hazards && data.hazards.length ? data.hazards : null;
  const fairways = data.fairways && data.fairways.length ? data.fairways : null;
  for (const h of holes) {
    h.bunkers = bunkers;
    h.hazards = hazards;
    h.fairways = fairways;
  }
  return { holes, teeSets: [] };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

/* ---------- wind indicator ---------- */
const COMPASS_POINTS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
function compassPointFromDegrees(deg) {
  if (deg == null) return "";
  return COMPASS_POINTS[Math.round(deg / 22.5) % 16];
}

/* live wind speed/gust/direction for a fixed lat/lon, via our own /api/wind proxy (mirrors the
   osm-* proxies — same reasoning: browser fetch() can't set a User-Agent, and it's one less
   external-API assumption to leave unverified after the OSM Nominatim/Overpass lesson earlier
   in this project). Refetches on an interval rather than reacting to every GPS update — wind
   barely changes hole to hole, and the underlying model itself only updates ~every 15 minutes,
   so there's nothing to gain from fetching more often than a golfer plays a few holes. */
function useWindData(lat, lon, unit) {
  const [state, setState] = useState({ speed: null, gust: null, direction: null, loading: false, error: null });
  useEffect(() => {
    if (lat == null || lon == null) return;
    let cancelled = false;
    async function load() {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const url = `/api/wind?lat=${lat}&lon=${lon}&unit=${unit === "kmh" ? "kmh" : "mph"}`;
        const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000);
        if (!res.ok) throw new Error("Wind lookup failed");
        const data = await res.json();
        const c = data.current || {};
        if (!cancelled) {
          setState({
            speed: c.wind_speed_10m ?? null,
            gust: c.wind_gusts_10m ?? null,
            direction: c.wind_direction_10m ?? null,
            loading: false, error: null,
          });
        }
      } catch {
        if (!cancelled) setState((s) => ({ ...s, loading: false, error: "Couldn't load wind data" }));
      }
    }
    load();
    const id = setInterval(load, 10 * 60 * 1000);
    return () => { cancelled = true; clearInterval(id); };
  }, [lat, lon, unit]);
  return state;
}

/* ---------- rangefinder: elevation-adjusted "plays as" distance ---------- */
/* 16 Aug — opt-in per round (see PlayTab's "🎯 Rangefinder" setup toggle). Uses point elevation,
   via our own /api/elevation proxy (see api/elevation.js), at the golfer's current position and
   the green to estimate whether a shot plays longer or shorter than the flat GPS distance —
   golfers' common rule of thumb is roughly +1 yard of "effective" distance per foot of elevation
   gain, -1 yard per foot of drop (a simplification, not real ballistics, but the same
   approximation this feature was explicitly scoped around).
   Two different caching/throttling rules for the two points being compared, since one is static
   for the whole hole and the other moves continuously as GPS updates:
   - the green's elevation doesn't change for a given hole — fetched once per hole (cached in a
     ref keyed by holeKey) and reused for every later recalculation on that same hole.
   - the golfer's own position elevation is refetched as they walk, but throttled to at most once
     every RANGEFINDER_REFETCH_MS *and* only once they've moved at least
     RANGEFINDER_REFETCH_MIN_YARDS since the last fetch — elevation along a single fairway barely
     changes shot to shot, and OpenTopoData's free public tier caps out at 1000 requests/day, so
     there's real reason not to hit it on every GPS tick (which can arrive every few seconds). */
const RANGEFINDER_REFETCH_MS = 30000;
const RANGEFINDER_REFETCH_MIN_YARDS = 15;
const METERS_TO_FEET = 3.28084;
function useRangefinder(enabled, holeKey, fromLat, fromLon, toLat, toLon, distanceYards) {
  const [state, setState] = useState({ playsAsYards: null, elevDeltaFt: null, error: null });
  const greenElevCache = useRef({}); // { [holeKey]: elevationMeters }
  const lastFromFetchRef = useRef(null); // { lat, lon, elevationMeters, atMs }

  useEffect(() => {
    if (!enabled || fromLat == null || fromLon == null || toLat == null || toLon == null || distanceYards == null) {
      setState({ playsAsYards: null, elevDeltaFt: null, error: null });
      return;
    }
    let cancelled = false;

    async function load() {
      try {
        const needGreen = greenElevCache.current[holeKey] == null;
        const last = lastFromFetchRef.current;
        const movedYards = last ? haversineYards(fromLat, fromLon, last.lat, last.lon) : Infinity;
        const elapsedMs = last ? Date.now() - last.atMs : Infinity;
        const needFrom = !last || movedYards >= RANGEFINDER_REFETCH_MIN_YARDS || elapsedMs >= RANGEFINDER_REFETCH_MS;
        if (!needGreen && !needFrom) return; // nothing stale enough to refresh yet

        const pairs = [];
        if (needFrom) pairs.push(`${fromLat},${fromLon}`);
        if (needGreen) pairs.push(`${toLat},${toLon}`);
        const url = `/api/elevation?locations=${encodeURIComponent(pairs.join("|"))}`;
        const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 10000);
        if (!res.ok) throw new Error("Elevation lookup failed");
        const data = await res.json();
        const results = data.results || [];
        let idx = 0;
        let fromElevM = last?.elevationMeters ?? null;
        if (needFrom) { fromElevM = results[idx]?.elevation ?? null; idx++; }
        let toElevM = greenElevCache.current[holeKey] ?? null;
        if (needGreen) { toElevM = results[idx]?.elevation ?? null; idx++; }

        if (needFrom && fromElevM != null) lastFromFetchRef.current = { lat: fromLat, lon: fromLon, elevationMeters: fromElevM, atMs: Date.now() };
        if (needGreen && toElevM != null) greenElevCache.current[holeKey] = toElevM;

        if (cancelled || fromElevM == null || toElevM == null) return;
        const deltaFt = (toElevM - fromElevM) * METERS_TO_FEET;
        setState({ playsAsYards: Math.round(distanceYards + deltaFt), elevDeltaFt: Math.round(deltaFt), error: null });
      } catch {
        if (!cancelled) setState((s) => ({ ...s, error: "elevation unavailable" }));
      }
    }
    load();
    return () => { cancelled = true; };
  }, [enabled, holeKey, fromLat, fromLon, toLat, toLon, distanceYards]);

  return state;
}

/* compass-rose dial: rotates the whole face (N/E/S/W ticks + wind arrow together) by
   -deviceHeading so it stays locked to the real world as the phone turns, the same way a
   physical compass does — a fixed triangle at the top marks "the way your phone is pointing."
   The arrow is drawn pointing DOWNWIND (the direction the wind is blowing TOWARD, wind-sock/
   flag style — how golfers already read wind on a course) rather than the meteorological
   "from" direction used in the text label next to it.
   Redesigned smaller and more minimal (13 Aug, at the user's request after a real round) — the
   N/E/S/W letters are gone (replaced by short tick marks, which don't need the extra radius
   text legibility required, letting the whole dial shrink) and the face/arrow use gradients
   plus a drop-shadow filter for a subtle raised "3D" look instead of a flat 2D pointer, while
   keeping the exact same live-rotation behavior that made the original version clear to read. */
function WindDial({ windDirection, heading, hasCompass, size }) {
  const r = size / 2;
  const toward = windDirection != null ? (windDirection + 180) % 360 : null;
  const roseRotation = hasCompass ? -heading : 0;
  const uid = useId();
  const faceGrad = `wind-face-${uid}`, arrowGrad = `wind-arrow-${uid}`, arrowShadow = `wind-shadow-${uid}`;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }}>
      <defs>
        {/* subtle dome/bevel on the face — lighter at top-left, darker at bottom-right */}
        <radialGradient id={faceGrad} cx="35%" cy="30%" r="75%">
          <stop offset="0%" stopColor={C.white} />
          <stop offset="100%" stopColor={C.paper2} />
        </radialGradient>
        {/* glossy fill on the arrow itself, brightest near the tip */}
        <linearGradient id={arrowGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#D65A4C" />
          <stop offset="100%" stopColor={C.flag} />
        </linearGradient>
        <filter id={arrowShadow} x="-50%" y="-50%" width="200%" height="200%">
          <feDropShadow dx="0" dy="1" stdDeviation="1" floodColor={C.fairwayDark} floodOpacity="0.35" />
        </filter>
      </defs>
      <g style={{ transform: `rotate(${roseRotation}deg)`, transformOrigin: `${r}px ${r}px`, transition: "transform 0.15s linear" }}>
        <circle cx={r} cy={r} r={r - 2} fill={`url(#${faceGrad})`} stroke={C.fairway} strokeWidth={1.25} />
        {/* short reference ticks at N/E/S/W stand in for the old letter labels — same four
            reference points, no text-legibility radius required, so the dial can be smaller */}
        {[0, 90, 180, 270].map((deg) => {
          const rad = (deg * Math.PI) / 180;
          const outer = r - 2.5, inner = deg === 0 ? r - 7 : r - 5.5;
          return (
            <line
              key={deg}
              x1={r + Math.sin(rad) * inner} y1={r - Math.cos(rad) * inner}
              x2={r + Math.sin(rad) * outer} y2={r - Math.cos(rad) * outer}
              stroke={C.turf} strokeWidth={deg === 0 ? 1.75 : 1.25} strokeLinecap="round"
            />
          );
        })}
        {toward != null && (
          <g style={{ transform: `rotate(${toward}deg)`, transformOrigin: `${r}px ${r}px` }} filter={`url(#${arrowShadow})`}>
            {/* solid gradient-filled needle, center out to the tip — a triangular head tapering
                into a narrow shaft, rather than the old thin stroked line + separate polygon */}
            <path
              d={`M ${r} ${r * 0.22}
                  L ${r + r * 0.17} ${r * 0.58} L ${r + r * 0.055} ${r * 0.58} L ${r + r * 0.055} ${r}
                  L ${r - r * 0.055} ${r} L ${r - r * 0.055} ${r * 0.58} L ${r - r * 0.17} ${r * 0.58} Z`}
              fill={`url(#${arrowGrad})`}
            />
          </g>
        )}
        <circle cx={r} cy={r} r={2} fill={C.fairway} />
      </g>
      <polygon points={`${r - 3.5},2 ${r + 3.5},2 ${r},8`} fill={C.ink} />
    </svg>
  );
}

/* the wind panel shown above the scorecard while actively scoring — dial + speed/gust text +,
   on iOS only, a one-tap "enable compass" prompt (see useCompassHeading). Renders nothing when
   there's no location to look wind up for, or the lookup hasn't returned anything yet, rather
   than cluttering the scoring screen with a loading/error state for an optional feature. */
function WindIndicator({ wind, compass, unit }) {
  if (wind.speed == null) return null;
  const unitLabel = unit === "kmh" ? "km/h" : "mph";
  const hasCompass = compass.heading != null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, border: `1px solid ${C.line}`, borderRadius: 8, padding: "8px 10px", background: C.white, width: "100%", boxSizing: "border-box" }}>
      {/* dial shrunk from 60→44px (13 Aug) — the redesigned arrow/ticks (see WindDial) don't
          need the old letter-label radius, so the panel reads just as clearly at this size
          while taking noticeably less vertical room */}
      <WindDial windDirection={wind.direction} heading={compass.heading || 0} hasCompass={hasCompass} size={44} />
      <div style={{ flex: 1, minWidth: 0, fontFamily: sans }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: C.ink }}>
          {Math.round(wind.speed)} {unitLabel}
          {wind.direction != null && <span style={{ color: C.turf, fontWeight: 400 }}> from {compassPointFromDegrees(wind.direction)}</span>}
        </div>
        {wind.gust != null && (
          <div style={{ fontSize: 12, color: C.flag, fontWeight: 600 }}>Gusts to {Math.round(wind.gust)} {unitLabel}</div>
        )}
        {compass.permission === "prompt" && (
          <button style={{ ...btnGhost, fontSize: 10, padding: "3px 7px", marginTop: 4 }} onClick={compass.requestPermission}>🧭 Enable live compass</button>
        )}
        {compass.permission === "denied" && (
          <div style={{ fontSize: 10, color: C.turf, marginTop: 3 }}>Compass permission denied — arrow shown relative to true north.</div>
        )}
        {compass.permission === "granted" && compass.signal === "stalled" && (
          <div style={{ fontSize: 10, color: C.turf, marginTop: 3, lineHeight: 1.5 }}>
            No compass signal — dial won't rotate as you turn.{" "}
            {compass.isSamsungBrowser ? (
              "This looks like Samsung Internet rather than Chrome — try opening this site in Chrome instead."
            ) : compass.diagnostic === "permission-denied" ? (
              "Motion sensors look blocked for this site — tap the site info (ⓘ or padlock) icon in the address bar → Permissions → Motion sensors, and allow it."
            ) : (
              "On Samsung phones, check the Quick Panel for a \"Sensors off\" toggle (turn it off), and make sure you're opening this in Chrome, not Samsung Internet."
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* how much real data a parsed hole carries — used to pick a winner when the same hole number
   shows up more than once (see dedup note in parseOSMHoleElements below) */
function holeCompleteness(h) {
  return [h.par, h.strokeIndex, h.yardageMeters, h.teeLat, h.greenLat].filter((v) => v != null).length;
}

/* the polygon vertex (from a real OSM `golf=tee`/`golf=green` shape) farthest from a given
   point — used both to pick the "back" of a tee box (farthest from the green, giving the
   longest/correct yardage for that specific tee rather than an averaged centroid) and, live
   during a round, the "back" of a green as seen from wherever a shot is being measured from
   (see greenAimPoint below) — since which edge counts as "back" depends on the angle you're
   approaching from, not one fixed point. Returns null for an empty/missing point list. */
function farthestVertexFrom(lat, lon, points) {
  let best = null, bestDist = -Infinity;
  for (const p of points || []) {
    if (p == null || p.lat == null || p.lon == null) continue;
    const d = haversineMeters(lat, lon, p.lat, p.lon);
    if (d > bestDist) { bestDist = d; best = { lat: p.lat, lon: p.lon }; }
  }
  return best;
}

/* the polygon vertex nearest a given point — the "front" counterpart to farthestVertexFrom
   above, used by greenAimPoint (below) for the 14 Aug front/back toggle: front-of-green is
   whichever vertex is CLOSEST to wherever the shot is being measured from, the near edge you'd
   actually clear first, while back-of-green (farthestVertexFrom) is the far edge. */
function nearestVertexFrom(lat, lon, points) {
  let best = null, bestDist = Infinity;
  for (const p of points || []) {
    if (p == null || p.lat == null || p.lon == null) continue;
    const d = haversineMeters(lat, lon, p.lat, p.lon);
    if (d < bestDist) { bestDist = d; best = { lat: p.lat, lon: p.lon }; }
  }
  return best;
}

/* Splits the raw Overpass response into (1) `golf=hole` ways — the existing per-hole
   par/distance/tee-green geometry — and (2) `golf=tee` points/areas — individual tee-box
   markers, some of which OpenStreetMap mappers colour-tag via `tee=<colour>` (e.g. `tee=red`;
   see the OSM wiki's Tag:golf=tee page) to indicate which physical tee-box that marker is.
   `api/osm-holes.js` fetches both kinds of element in the same query (13 Aug, tee-box
   OSM-detection round) — this function is what actually tells them apart, since both element
   kinds mix together in one flat `elements` array. */
function parseOSMHoleElements(data) {
  const elements = data.elements || [];

  const holeWays = elements.filter((el) => (el.tags || {}).golf === "hole");
  const parsed = holeWays
    .map((el) => {
      const tags = el.tags || {};
      const geom = el.geometry || [];
      let meters = 0;
      for (let i = 1; i < geom.length; i++) meters += haversineMeters(geom[i - 1].lat, geom[i - 1].lon, geom[i].lat, geom[i].lon);
      const tee = geom[0], green = geom[geom.length - 1];
      return {
        number: tags.ref ? Number(tags.ref) : null,
        par: tags.par ? Number(tags.par) : null,
        strokeIndex: tags.handicap ? Number(tags.handicap) : null,
        yardageMeters: meters ? Math.round(meters) : null,
        teeLat: tee?.lat ?? null,
        teeLon: tee?.lon ?? null,
        greenLat: green?.lat ?? null,
        greenLon: green?.lon ?? null,
      };
    })
    .filter((h) => h.number != null && !isNaN(h.number));

  // A bounding-box (or, occasionally, an area) query can pick up `golf=hole` ways belonging to
  // a different, geographically close course that happens to number its holes the same way —
  // seen in practice as a course reporting double (or a handful extra) the holes it actually
  // has. Dedupe by hole number, keeping whichever candidate has more real data, so a stray
  // duplicate never inflates the hole count or silently overwrites a fully-mapped hole with a
  // bare one.
  const byNumber = new Map();
  for (const h of parsed) {
    const existing = byNumber.get(h.number);
    if (!existing || holeCompleteness(h) > holeCompleteness(existing)) byNumber.set(h.number, h);
  }
  const holes = [...byNumber.values()].sort((a, b) => a.number - b.number);

  // golf=green elements: real green polygon shapes, sometimes tagged with ref=<hole> just like
  // golf=hole ways — confirmed live on richly-mapped courses (14 Aug back-edge round). Not
  // queried at all before this round; when present, this is what makes an actual "back of the
  // green" point meaningful, instead of reusing the golf=hole line's own end vertex (which is
  // often digitized stopping at the pin or front of the green, not its true back edge). Matched
  // to a hole the same way tee markers are below (explicit ref first, else nearest-by-position —
  // here compared against the hole's EXISTING (line-endpoint) green point, since that's a much
  // closer physical match for a green polygon's centroid than the hole's tee point would be).
  const rawGreenElements = elements.filter((el) => (el.tags || {}).golf === "green");
  const holesByNumberForGreens = new Map(holes.map((ho) => [ho.number, ho]));
  const greenPolysByHole = new Map(); // hole number -> { geom, fromRef, distanceToKnown }
  for (const el of rawGreenElements) {
    const tags = el.tags || {};
    const geom = el.geometry && el.geometry.length ? el.geometry : (el.lat != null ? [{ lat: el.lat, lon: el.lon }] : []);
    if (!geom.length) continue;
    const centroidLat = geom.reduce((s, p) => s + p.lat, 0) / geom.length;
    const centroidLon = geom.reduce((s, p) => s + p.lon, 0) / geom.length;
    const explicitNumber = tags.ref ? Number(tags.ref) : null;
    const hasRef = explicitNumber != null && !isNaN(explicitNumber);
    const number = hasRef ? explicitNumber : nearestHoleNumber(centroidLat, centroidLon, holes, "green");
    if (number == null) continue;
    const candidateGeom = geom.map((p) => ({ lat: p.lat, lon: p.lon }));
    // 21 Dec, second pass -- confirmed in the wild via a debug scan of the real import data:
    // Stellenbosch hole 12's actual green (~1m from the hole's own known point) was STILL losing
    // this tie-break to a wrong ~930m-away De Zalze green, because "prefer more vertices" has
    // nothing to do with which candidate is actually correct — a wrong green can easily be more
    // finely surveyed than a right one. Now prefers whichever non-ref candidate is actually CLOSER
    // to the hole's own already-known green point instead (the same trusted reference point the
    // sanity check below already uses).
    const targetHole = holesByNumberForGreens.get(number);
    const near = targetHole?.greenLat != null ? nearestVertexFrom(targetHole.greenLat, targetHole.greenLon, candidateGeom) : null;
    const distanceToKnown = near ? haversineMeters(targetHole.greenLat, targetHole.greenLon, near.lat, near.lon) : Infinity;
    const existing = greenPolysByHole.get(number);
    // an explicit ref match always outranks a guessed one; otherwise prefer whichever candidate is
    // closer to the hole's own known point
    if (!existing || (hasRef && !existing.fromRef) || (hasRef === existing.fromRef && distanceToKnown < existing.distanceToKnown)) {
      greenPolysByHole.set(number, { geom: candidateGeom, fromRef: hasRef, distanceToKnown });
    }
  }
  /* 21 Dec — a green with no ref tag only gets matched to a hole by proximity (nearestHoleNumber
     above), which is a guess, not real OSM data — the same risk class as the bunker/hazard
     misattribution fixed 6 Nov (superseded 7 Nov by "show everything" for those three types, but a
     green can't use that fix: each hole genuinely has exactly one). Confirmed in the wild:
     Stellenbosch Golf Club's hole 12 (its own golf=hole way already gives a sensible ~478m
     tee-to-green, a normal par 5) was instead picking up a green ~930m from its own tee — reported
     by the user as "a green on De Zalze golf course [a nearby course] a kilometer away." A guessed
     match is only trusted now if it lands within GREEN_MATCH_SANITY_METERS of the hole's own
     already-known green point (from the golf=hole way's own authored linestring, always reliable);
     otherwise it's rejected and the hole keeps its original line-endpoint green rather than being
     silently relocated by hundreds of metres. An explicit ref match is always trusted — there's no
     guess involved.
     21 Dec fix: the sanity check originally compared the hole's known green point against `back`
     (farthestVertexFrom -- the far edge of the candidate green, used for the "distance to back of
     green" display). That systematically OVERSTATES the gap for a genuinely correct match on a
     large/elongated green -- e.g. Stellenbosch's own hole 12 (a 478m par 5) kept its green rejected
     even after the De Zalze mismatch was fixed, because the hole's own authored line ends nearer
     the green's front than its surveyed back edge, pushing the farthest-vertex distance past 100m
     even though the polygon was the right one. The sanity check now compares against `near`
     (nearestVertexFrom) -- the closest point on the candidate to the hole's known point -- which
     isn't skewed by how large or which way the green happens to be shaped; `back` is still what
     gets stored as the display point once a match is trusted. */
  const GREEN_MATCH_SANITY_METERS = 100;
  for (const h of holes) {
    const entry = greenPolysByHole.get(h.number);
    if (!entry) { h.greenPolygon = null; continue; }
    if (h.teeLat != null) {
      const back = farthestVertexFrom(h.teeLat, h.teeLon, entry.geom);
      const near = nearestVertexFrom(h.greenLat, h.greenLon, entry.geom);
      const trusted = back && near && (entry.fromRef || haversineMeters(h.greenLat, h.greenLon, near.lat, near.lon) <= GREEN_MATCH_SANITY_METERS);
      if (trusted) {
        h.greenPolygon = entry.geom;
        h.greenLat = back.lat; h.greenLon = back.lon;
      } else {
        h.greenPolygon = null;
      }
    } else if (entry.fromRef) {
      h.greenPolygon = entry.geom;
    } else {
      h.greenPolygon = null;
    }
  }

  // golf=bunker / golf=water_hazard / golf=lateral_water_hazard / golf=fairway elements. These
  // used to be matched to a single "owning" hole (3 Nov bunker/hazard round, 5 Nov fairway round,
  // then two 6 Nov rounds trying to make that matching more accurate — a shared-hole-pair margin,
  // then fairway-polygon containment). The user explicitly asked to drop all of that (7 Nov):
  // *"trying to gauge if bunkers are part of a hole... might be overthinking the whole thing...
  // please ensure that you display all bunkers and hazards... and also ensure you display all
  // fairways."* Per the OSM wiki these features carry no parent-relation linking them to a hole at
  // all — course membership was always an inferred guess, never real data — so every hole now just
  // gets the SAME course-wide list of every mapped bunker, hazard, and fairway, with no attempt to
  // guess which hole "owns" which one. What keeps a hole's own view from turning into a jumble of
  // every bunker on the course is that the view itself stays tightly zoomed to that hole's own
  // tee/green (see HoleViewModal/HoleDiagramVector below, which deliberately do NOT expand their
  // framing to fit bunker/hazard/fairway extents any more) — anything far from this hole's own
  // corridor just falls outside the frame, the same way a real too-far-away landmark would.
  function collectAllPolygons(golfValue) {
    const result = [];
    for (const el of elements.filter((e) => (e.tags || {}).golf === golfValue)) {
      const geom = el.geometry && el.geometry.length ? el.geometry : (el.lat != null ? [{ lat: el.lat, lon: el.lon }] : []);
      if (geom.length < 1) continue;
      result.push(geom.map((p) => ({ lat: p.lat, lon: p.lon })));
    }
    return result;
  }
  const allBunkers = collectAllPolygons("bunker");
  const allFairways = collectAllPolygons("fairway");
  const allHazards = [
    ...collectAllPolygons("water_hazard").map((vertices) => ({ kind: "water_hazard", vertices })),
    ...collectAllPolygons("lateral_water_hazard").map((vertices) => ({ kind: "lateral_water_hazard", vertices })),
  ];
  for (const h of holes) {
    h.bunkers = allBunkers.length ? allBunkers : null;
    h.hazards = allHazards.length ? allHazards : null;
    h.fairways = allFairways.length ? allFairways : null;
  }

  // golf=tee elements: a node has lat/lon directly; an area (way/multipolygon) is returned as
  // a geometry ring by `out geom`, so its center is approximated as the average of its
  // vertices — plenty precise for "which tee box is this," not meant to be exact-centroid.
  //
  // REAL-WORLD TAGGING, confirmed 13 Aug by querying two actual mapped courses directly (one a
  // random well-known course, one the app's own user's course, hand-verified against what he
  // knew he'd mapped) — both wiki-documented conventions this originally assumed turned out to
  // not hold in practice:
  // (1) `ref=*` (the wiki's documented way to associate a tee marker with its hole number) is
  //     essentially never present on real golf=tee elements, even on richly-mapped courses.
  //     Every real course checked instead relies on **spatial proximity** — a tee marker simply
  //     sits near its own hole's start and nowhere near any other hole's. So hole association is
  //     now done by nearest-hole-by-tee-point matching (`nearestHoleNumber`, below) against the
  //     golf=hole ways already parsed above, falling back to an explicit `ref` first in case a
  //     future/other course's mapper *does* tag it (costs nothing to prefer it when present).
  // (2) `tee=*` is very commonly a **semicolon-separated list**, e.g. `tee=white;blue` — one
  //     physical tee-box shape shared by two (or three) color markers sitting on the same pad,
  //     not one color per element. Each color in the list needs its own tee-set entry sharing
  //     that box's location (and any per-color distance below), not one combined "white;blue"
  //     pseudo-color (which wouldn't match any preset and would be meaningless to a player).
  // (3) Some mappers (seen on the course with `source: coct-2015` tags) add authoritative
  //     `dist:<colour>=<value>` tags with their own real-world-measured yardage for that specific
  //     color (usually in meters, e.g. `"dist:red":"287meters"`, occasionally missing the unit
  //     suffix or with a typo like "maters") — strictly better than our own tee-point-to-green
  //     haversine estimate when present, so it's extracted here and preferred in buildOSMTeeSets.
  const rawTeeElements = elements.filter((el) => (el.tags || {}).golf === "tee");
  const teeBoxes = rawTeeElements
    .flatMap((el) => {
      const tags = el.tags || {};
      if (!tags.tee) return [];
      const geom = el.geometry || [];
      let lat = el.lat, lon = el.lon;
      if (lat == null && geom.length) {
        lat = geom.reduce((s, p) => s + p.lat, 0) / geom.length;
        lon = geom.reduce((s, p) => s + p.lon, 0) / geom.length;
      }
      if (lat == null || lon == null) return [];
      const explicitNumber = tags.ref ? Number(tags.ref) : null;
      const number = explicitNumber != null && !isNaN(explicitNumber) ? explicitNumber : nearestHoleNumber(lat, lon, holes);
      if (number == null) return [];

      // BACK OF TEE BOX (14 Aug back-edge round): real golf=tee elements are commonly mapped as
      // full polygons (13-19 vertices, confirmed live), not simple points — collapsing that to a
      // centroid (above) is fine for "which tee box is this" hole-matching, but understates the
      // actual play distance from this specific tee. Once this marker's hole is known, pick the
      // polygon vertex farthest from that hole's own green — i.e. the deepest point of the tee
      // box in the direction away from the shot, which is what "back of the tee box" means and
      // gives the longest (correct) yardage for this tee. Simple node-type markers (geom.length
      // <= 1) have no "back" to pick and keep the point/centroid as before.
      let pointLat = lat, pointLon = lon;
      if (geom.length > 1) {
        const matchedHole = holes.find((h) => h.number === number);
        if (matchedHole && matchedHole.greenLat != null) {
          const back = farthestVertexFrom(matchedHole.greenLat, matchedHole.greenLon, geom);
          if (back) { pointLat = back.lat; pointLon = back.lon; }
        }
      }

      const colors = String(tags.tee).split(";").map((c) => c.trim()).filter(Boolean);
      const distKeys = Object.keys(tags).filter((k) => k.toLowerCase().startsWith("dist:"));
      return colors.map((color) => {
        const distKey = distKeys.find((k) => k.slice(5).toLowerCase() === color.toLowerCase());
        const rawDist = distKey ? tags[distKey] : null;
        const distMeters = rawDist != null ? parseFloat(String(rawDist).replace(/[^0-9.]/g, "")) : NaN;
        return { number, color, lat: pointLat, lon: pointLon, distMeters: isNaN(distMeters) ? null : distMeters };
      });
    });

  return { holes, teeBoxes };
}

/* real golf=tee (and golf=green) elements essentially never carry a hole-number tag in practice
   (see the note above parseOSMHoleElements's teeBoxes) — this finds whichever hole's own anchor
   point (already parsed from its golf=hole way, see `holes` above) is physically closest to a
   marker's own position, which is how a human would identify "whose hole is this" too. `anchor`
   picks which point on each hole to compare against — "tee" (default, used for golf=tee markers)
   or "green" (used for golf=green polygons, a much closer physical match than the tee would be).
   Returns null if no hole in this course has a usable anchor point to compare against. */
function nearestHoleNumber(lat, lon, holes, anchor = "tee") {
  let best = null, bestDist = Infinity;
  for (const h of holes) {
    // "both" (added for bunker/hazard matching, 3 Nov) — unlike a tee marker or a green, a
    // bunker can sit anywhere along a hole's corridor (greenside, fairway, even near the tee),
    // so comparing against only one end of the hole would wrongly favor a neighboring hole's
    // closer end. Comparing against whichever of this hole's own tee/green is nearer approximates
    // "which hole's corridor is this actually inside of" much better than either end alone.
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

/* "front" or "back" of the green from wherever a shot is being measured from right now — not a
   fixed point. When the hole's real green polygon is known (see parseOSMHoleElements), returns
   whichever vertex is nearest (target "front") or farthest (target "back", the default —
   matches the 14 Aug back-edge feature's original behavior) from fromLat/fromLon, which is what
   "front"/"back" mean once you account for the angle you're approaching from. Falls back to the
   hole's static greenLat/greenLon (itself the tee-anchored back-of-green when a polygon was
   available at course-save time, or the older line-endpoint approximation otherwise) — for any
   hole with no polygon, front and back are the same single point, since there's nothing else to
   distinguish between (the 14 Aug front/back toggle is hidden for these holes in the UI for
   exactly this reason — see GreenTargetToggle). Returns null only when neither is available. */
function greenAimPoint(fromLat, fromLon, hole, target = "back") {
  if (!hole) return null;
  if (hole.greenPolygon && hole.greenPolygon.length && fromLat != null && fromLon != null) {
    const picked = target === "front" ? nearestVertexFrom(fromLat, fromLon, hole.greenPolygon) : farthestVertexFrom(fromLat, fromLon, hole.greenPolygon);
    if (picked) return picked;
  }
  return hole.greenLat != null ? { lat: hole.greenLat, lon: hole.greenLon } : null;
}

/* small Front/Back segmented toggle — the 14 Aug UI for choosing which edge of the green
   greenAimPoint measures to. Shown wherever a live green distance appears (StrokeHoleCard/
   BetterBallFocusedHole headers, DriveMapModal) so it can be flipped "at any given time" during
   a hole/shot per the user's explicit request, all backed by the same single round-level
   greenTarget state (PlayTab) — not a separate memory per hole, so flipping it anywhere updates
   every other reading immediately. Callers gate this on hole.greenPolygon existing — with no
   polygon, front and back resolve to the same point (see greenAimPoint), so showing a toggle
   that changes nothing would just be confusing. */
/* `width`/`height` (19 Aug) are optional — when passed (the two hole-header call sites, so the
   toggle matches the "View green" button below it exactly) the wrapper gets a fixed border-box
   size, its two segments switch to flex:1 to split the width evenly, and their padding switches
   to flex-centering so the (fixed) height doesn't just get eaten by the original vertical
   padding; left undefined (DriveMapModal) it keeps its original content-hugging size. */
function GreenTargetToggle({ value, onChange, width, height }) {
  const fixed = width != null || height != null;
  return (
    <div onClick={(e) => e.stopPropagation()} style={{ display: "inline-flex", border: `1px solid ${C.line}`, borderRadius: 5, overflow: "hidden", flexShrink: 0, boxSizing: "border-box", ...(width ? { width } : {}), ...(height ? { height } : {}) }}>
      {["front", "back"].map((opt) => (
        <button
          key={opt}
          onClick={() => onChange(opt)}
          style={{
            fontSize: 13, fontFamily: sans, fontWeight: 700, cursor: "pointer",
            border: "none", textTransform: "capitalize", textAlign: "center",
            padding: fixed ? "0 9px" : "8px 12px", flex: width ? 1 : undefined,
            display: fixed ? "flex" : undefined, alignItems: fixed ? "center" : undefined, justifyContent: fixed ? "center" : undefined,
            background: value === opt ? C.fairway : C.white,
            color: value === opt ? C.white : C.turf,
          }}
        >
          {opt}
        </button>
      ))}
    </div>
  );
}

/* small shared renderer for the rangefinder's elevation-adjusted "plays as" note (16 Aug) —
   appended next to an existing live-distance readout wherever the rangefinder is enabled for the
   round and elevation data has resolved for the current position. Renders nothing while
   loading/unresolved/unavailable, matching the wind indicator's silent-fail pattern (an optional
   enhancement failing quietly rather than showing a stale or error placeholder next to a real,
   already-useful GPS distance). */
function RangefinderNote({ playsAsYards, distanceUnit }) {
  if (playsAsYards == null) return null;
  const unitLabel = distanceUnit === "m" ? "m" : "y";
  return (
    <span style={{ color: C.flag, fontWeight: 700, marginLeft: 4, whiteSpace: "nowrap" }}>
      (plays {Math.round(displayDistance(playsAsYards, distanceUnit))}{unitLabel})
    </span>
  );
}

/* Groups raw golf=tee markers (see parseOSMHoleElements) into named tee sets — one per
   distinct `tee=*` tag value found, each carrying its own per-hole yardage (computed from that
   specific tee marker's real GPS position to the hole's green, not approximated from the
   golf=hole way) and the marker's own coordinates for live GPS use. A color/designation only
   showing up on some holes is fine — getTeeHole() already falls back to the course's base hole
   data for any hole a given tee set doesn't cover (e.g. partial mapping coverage). Sorted by
   how many holes each tee actually covers (most-complete first) — CoursesTab uses this order
   to decide which detected tee, if any, upgrades the primary/default table (see applyOSMHoles). */
function buildOSMTeeSets(holes, teeBoxes) {
  const holesByNumber = new Map(holes.map((h) => [h.number, h]));
  const groups = new Map(); // colorKey (lowercased tee=* tag) -> Map(holeNumber -> {lat,lon,distMeters})
  for (const tb of teeBoxes) {
    const key = tb.color.toLowerCase();
    if (!groups.has(key)) groups.set(key, new Map());
    const m = groups.get(key);
    if (!m.has(tb.number)) m.set(tb.number, { lat: tb.lat, lon: tb.lon, distMeters: tb.distMeters });
  }
  const sets = [];
  for (const [colorKey, ptsByHole] of groups) {
    const info = resolveTeeColor(colorKey);
    const holesObj = {};
    for (const [num, pt] of ptsByHole) {
      const baseHole = holesByNumber.get(num);
      // prefer a mapper-supplied `dist:<colour>` value (real-world-measured, see
      // parseOSMHoleElements) over our own tee-point-to-green estimate when present
      const yardage = pt.distMeters != null
        ? Math.round(pt.distMeters / 0.9144)
        : baseHole?.greenLat != null
          ? Math.round(haversineMeters(pt.lat, pt.lon, baseHole.greenLat, baseHole.greenLon) / 0.9144)
          : null;

      // SANITY CHECK, added 13 Aug after the user reported real, wrong-looking data at a course
      // he personally mapped (Mowbray) — red tees showing up LONGER than blue tees, which
      // shouldn't happen (tee colors have a real, known distance hierarchy). Root cause: since
      // real golf=tee elements essentially never carry a hole number (see nearestHoleNumber
      // above), a tee marker can get matched to the wrong nearby hole when two holes route close
      // together — producing a distance that's technically "computed correctly" for the wrong
      // hole. Cross-checking against that hole's OWN already-trusted yardage (from its
      // golf=hole way, unrelated to any tee-marker matching) catches exactly this: a genuinely
      // mismatched point produces a wildly different distance than the hole's real length, so
      // it's dropped here rather than shown as a plausible-looking wrong number.
      const baseYardageMeters = baseHole?.yardageMeters;
      const rawMeters = pt.distMeters != null ? pt.distMeters : (yardage != null ? yardage * 0.9144 : null);
      const isPlausible = baseYardageMeters == null || rawMeters == null
        ? true
        : Math.abs(rawMeters - baseYardageMeters) <= Math.max(130, baseYardageMeters * 0.45);
      if (yardage != null && isPlausible) {
        holesObj[num] = { yardage, teeLat: pt.lat, teeLon: pt.lon };
      }
    }
    sets.push({ colorKey, name: info.name, color: info.color, holeCount: Object.keys(holesObj).length, holes: holesObj });
  }

  // COVERAGE FILTER, added 13 Aug at the user's explicit request ("if a color does not have 18
  // values found then ignore the color entirely") — a color that, after the sanity check above,
  // doesn't cover every hole this course actually has data for is more likely a partial/garbled
  // detection than a real, intentionally-partial tee set, and showing it was exactly what read
  // as "random color tees... don't really line up." Dropped entirely rather than shown partial.
  const fullCoverage = sets.filter((s) => s.holeCount === holes.length);
  fullCoverage.sort((a, b) => b.holeCount - a.holeCount || a.name.localeCompare(b.name));
  return fullCoverage;
}

/* throws (rather than silently returning []) when the lookup fails, so the caller can
   tell "this course genuinely has no mapped holes" apart from "the service is down/busy".
   The mirror-fallback logic now lives server-side in api/osm-holes.js — this just calls that
   one same-origin endpoint.
   Pass the full OSM candidate (osmType/osmId + boundingbox), not just the boundingbox — when
   the candidate is a way/relation (i.e. has real mapped geometry, not just a point), the
   server restricts the search to holes within that specific course's own area instead of a
   bounding box, which otherwise can sweep in a nearby course's holes (see api/osm-holes.js). */
async function fetchOSMHoles(candidate) {
  const boundingbox = candidate?.boundingbox;
  if (!boundingbox && !(candidate?.osmType && candidate?.osmId != null)) return { holes: [], teeSets: [] };
  const params = new URLSearchParams();
  if (candidate?.osmType && candidate?.osmId != null) {
    params.set("osmType", candidate.osmType);
    params.set("osmId", String(candidate.osmId));
  }
  if (boundingbox) {
    const [south, north, west, east] = boundingbox;
    params.set("south", south); params.set("north", north); params.set("west", west); params.set("east", east);
  }
  const url = `/api/osm-holes?${params.toString()}`;
  try {
    const res = await fetchWithTimeout(url, {}, 20000);
    if (!res.ok) {
      let detail = "";
      try {
        const body = await res.json();
        detail = body && body.error ? ` (${body.error})` : "";
      } catch {}
      throw new Error(`Hole lookup failed${detail || `: ${res.status}`}`);
    }
    const data = await res.json();
    const { holes, teeBoxes } = parseOSMHoleElements(data);
    const teeSets = buildOSMTeeSets(holes, teeBoxes);
    return { holes, teeSets };
  } catch (e) {
    const err = new Error("Hole lookup failed");
    err.cause = e;
    throw err;
  }
}

const COUNT_TABLE = { 3: 1, 4: 1, 5: 1, 6: 2, 7: 2, 8: 2, 9: 3, 10: 3, 11: 3, 12: 4, 13: 4, 14: 4, 15: 5, 16: 5, 17: 6, 18: 6, 19: 7 };
function countToUse(n) {
  if (n < 3) return 0;
  if (n >= 20) return 8;
  return COUNT_TABLE[n];
}
function computeHandicapIndex(differentials) {
  const n = differentials.length;
  const c = countToUse(n);
  if (c === 0) return null;
  const sorted = [...differentials].sort((a, b) => a - b);
  const lowest = sorted.slice(0, c);
  const avg = lowest.reduce((s, v) => s + v, 0) / lowest.length;
  return Math.round(avg * 0.96 * 10) / 10;
}
function courseHandicap(handicapIndex, slope, rating, par) {
  if (handicapIndex == null) return 0;
  const s = slope || 113;
  const r = rating != null ? rating : par;
  return Math.round(handicapIndex * (s / 113) + (r - par));
}
function strokesOnHole(ch, strokeIndex) {
  if (!strokeIndex) return 0;
  const base = Math.floor(ch / 18);
  const extra = (ch % 18) >= strokeIndex ? 1 : 0;
  return Math.max(0, base + extra);
}
/* Stableford points for one hole (19 Aug, Stats drawer) — standard net-score table: par = 2,
   birdie = 3, eagle = 4, ... bogey = 1, double-bogey-or-worse (net) = 0. `strokesReceived` is
   this player's strokesOnHole(...) allowance for that hole. Returns null (not 0) when there's
   no recorded score, so callers can tell "not played" apart from a genuine 0-point hole. */
function stablefordPoints(gross, par, strokesReceived) {
  if (gross == null || gross === "" || isNaN(gross)) return null;
  const net = gross - strokesReceived;
  return Math.max(0, 2 - (net - par));
}
/* Round-level Stableford total for one player, walking the same courseHoles + saved per-hole
   cells every other round-detail stat uses. Returns null (not 0) if nothing's been scored yet. */
function computeStablefordTotal(round, pid, courseHoles) {
  const holes = round.scores[pid]?.holes || {};
  const ch = round.scores[pid]?.courseHandicap ?? 0;
  let total = 0, counted = 0;
  courseHoles.forEach((h) => {
    const cell = holes[h.number];
    if (!cell || cell.gross === "" || cell.gross == null) return;
    const pts = stablefordPoints(Number(cell.gross), h.par, strokesOnHole(ch, h.strokeIndex));
    if (pts != null) { total += pts; counted += 1; }
  });
  return counted ? total : null;
}
/* WHS score differential for a completed round — the same formula finishStrokeRound uses when
   it pushes a new differential onto player.differentials (see there), just recomputed here from
   the saved round/tee data so the Stats drawer can show it without a separate stored field. */
function computeScoreDifferential(round, pid, course) {
  const s = round.scores[pid];
  if (!s || s.gross == null || s.gross === "") return null;
  const tee = teeById(course, s.teeId);
  const rating = tee?.rating ?? course?.rating ?? round.par;
  const slope = tee?.slope || 113;
  if (rating == null) return null;
  return Math.round((((s.gross - rating) * 113) / slope) * 10) / 10;
}
function parTotal(course) {
  return course.holes.reduce((s, h) => s + (Number(h.par) || 0), 0);
}

/* ---- tee boxes (added 13 Aug, at the user's request) ----
   Different colored tee boxes play different yardages (and carry their own course
   rating/slope) on the same course — this lets each player in a round pick which tees they're
   playing, rather than the whole group being locked to one shared yardage table.

   Preset color list, per the user's choice — a course's `tees` array picks from these names
   but stores its own color/rating/slope/per-hole yardage, so this is just the manual-entry
   dropdown's option list, not a fixed schema. Gold/Red reuse the app's existing brass/flag
   colors so they stay within the established palette rather than introducing new ones.
   Extended (13 Aug, tee-box OSM-detection round) beyond the original 5 so that a color OSM
   actually reports (see `resolveTeeColor` below) almost always has a matching preset — avoids
   a mismatched/blank primary-tee dropdown when OpenStreetMap's own `tee=<colour>` tagging uses
   a color outside the original Black/Blue/White/Gold/Red set. */
const TEE_PRESETS = [
  { name: "Black", color: "#1A1A1A" },
  { name: "Blue", color: "#2C5AA0" },
  { name: "White", color: "#FBF9F2" },
  { name: "Gold", color: "#A98B4F" },
  { name: "Red", color: "#B23A2E" },
  { name: "Yellow", color: "#D9B44A" },
  { name: "Green", color: "#3C7A45" },
  { name: "Silver", color: "#B8B8B8" },
  { name: "Orange", color: "#CC6A2C" },
];

/* Resolves an OpenStreetMap `tee=*` tag value (e.g. "red", "championship") to a display
   name + color — matches a known preset case-insensitively where possible (covers the
   overwhelming majority of real-world tags: red/white/blue/black/gold/yellow/green/silver/
   orange), and falls back to title-casing the raw tag with a neutral grey for anything else
   (e.g. "championship", "members") so unusual-but-real tagging still shows up as a usable,
   distinctly-labeled tee rather than being silently dropped. */
function resolveTeeColor(rawTag) {
  const key = String(rawTag || "").trim().toLowerCase();
  const preset = TEE_PRESETS.find((p) => p.name.toLowerCase() === key);
  if (preset) return preset;
  const name = key.replace(/\b\w/g, (c) => c.toUpperCase());
  return { name, color: "#8A8A8A" };
}

/* Courses created before this feature (or never given an explicit tee box) have no `tees`
   array at all — rather than migrating every stored course, this synthesizes a single
   "Default" tee from the course's own legacy top-level fields (course.rating/slope and each
   hole's yardage/teeLat/teeLon — note: despite OSM-derived intermediate values being in
   meters, a course's saved `hole.yardage` is always in YARDS, the app's canonical distance
   unit — see displayDistance/ydToM/mToYd), so old and new courses can be read through the
   exact same helper uniformly. Always returns at least one tee. */
function getCourseTees(course) {
  if (course?.tees?.length) return course.tees;
  const holes = {};
  (course?.holes || []).forEach((h) => {
    holes[h.number] = { yardage: h.yardage ?? null, teeLat: h.teeLat ?? null, teeLon: h.teeLon ?? null };
  });
  return [{ id: "__default", name: "Default", color: C.turf, rating: course?.rating ?? null, slope: course?.slope ?? null, holes }];
}

/* per-tee, per-hole yardage (yards) + tee coordinates, with a graceful fallback: if the chosen
   tee exists but happens to have no data for this specific hole (e.g. partial OpenStreetMap
   coverage — some holes' tee markers colour-tagged, others not), falls back to the course's
   own base hole data rather than showing nothing. teeId of null/undefined/unrecognized also
   falls back to the first tee in the list (getCourseTees always returns at least one). */
function getTeeHole(course, teeId, holeNumber) {
  const tees = getCourseTees(course);
  const tee = tees.find((t) => t.id === teeId) || tees[0];
  const fromTee = tee?.holes?.[holeNumber];
  const baseHole = (course?.holes || []).find((h) => h.number === holeNumber);
  return {
    yardage: fromTee?.yardage ?? baseHole?.yardage ?? null,
    teeLat: fromTee?.teeLat ?? baseHole?.teeLat ?? null,
    teeLon: fromTee?.teeLon ?? baseHole?.teeLon ?? null,
  };
}
function teeById(course, teeId) {
  const tees = getCourseTees(course);
  return tees.find((t) => t.id === teeId) || tees[0];
}

/* orders a course's holes starting from the chosen tee (1st or 10th), wrapping around —
   used by the per-hole stroke-play scoring view so "starting hole" just rotates play order */
function playOrderHoles(holes, startNumber) {
  const sorted = (holes || []).slice().sort((a, b) => a.number - b.number);
  const startIdx = sorted.findIndex((h) => h.number === startNumber);
  if (startIdx <= 0) return sorted;
  return [...sorted.slice(startIdx), ...sorted.slice(0, startIdx)];
}

/* distances are always stored in yards; convert only for display/entry */
const ydToM = (yd) => (yd == null || yd === "" ? "" : Math.round(Number(yd) * 0.9144));
const mToYd = (m) => (m == null || m === "" ? "" : Math.round(Number(m) / 0.9144));
function displayDistance(yardsValue, unit) {
  if (yardsValue == null || yardsValue === "") return "";
  return unit === "m" ? ydToM(yardsValue) : yardsValue;
}
function toYardsFromInput(inputValue, unit) {
  if (inputValue === "") return "";
  return unit === "m" ? mToYd(inputValue) : Number(inputValue);
}

/* shot-shape stats */
function computeShotStats(shotStats) {
  const list = shotStats || [];
  const par45 = list.filter((s) => s.par !== 3);
  const par3 = list.filter((s) => s.par === 3);
  const pct = (arr, shape) => (arr.length ? Math.round((100 * arr.filter((s) => s.shape === shape).length) / arr.length) : null);
  return {
    par45Count: par45.length,
    fairwayPct: pct(par45, "fairway"),
    leftPct: pct(par45, "left"),
    rightPct: pct(par45, "right"),
    par3Count: par3.length,
    girPct: pct(par3, "green"),
    par3LeftPct: pct(par3, "left"),
    par3RightPct: pct(par3, "right"),
    par3LongPct: pct(par3, "long"),
    par3ShortPct: pct(par3, "short"),
  };
}

/* stroke-play round stats for one player: FIR/GIR/putts/drive shape breakdown */
function computeRoundStats(round, pid, courseHoles) {
  const holes = round.scores[pid]?.holes || {};
  let totalPutts = 0, puttsCount = 0;
  let firHit = 0, firAttempts = 0;
  let girHit = 0, girAttempts = 0;
  const shapeCounts = { left: 0, fairway: 0, right: 0 };
  /* par-3 tee shots share the same `shape` field as par-4/5 drives, just with a wider option
     set (left/green/right/long/short — see ShapeSelector) — this was already being recorded,
     just never tallied up anywhere, so the Stats drawer's Par-3 donut (19 Aug) is real data
     from day one, no new capture step needed. */
  const par3ShapeCounts = { left: 0, green: 0, right: 0, long: 0, short: 0 };
  /* putts-per-hole distribution for the Stats drawer's "Putts per hole" bar chart (19 Aug) —
     buckets 4+ together since anything from there up reads the same on a bar chart and keeps
     the row count fixed regardless of how bad a single hole got. */
  const puttsDist = { 0: 0, 1: 0, 2: 0, 3: 0, "4+": 0 };
  /* strokes-by-score-type distribution for the Stats drawer's "Strokes by hole" bar chart —
     same diff-from-par bucketing ScoreBadge already uses for its border styling, just counted
     instead of styled, and split into Dbl+/Worse (ScoreBadge only needed one "2 or worse" case). */
  const strokesByType = { eagle: 0, birdie: 0, par: 0, bogey: 0, dbl: 0, worse: 0 };
  let penaltyCount = 0;
  courseHoles.forEach((h) => {
    const cell = holes[h.number];
    if (!cell) return;
    const putts = Number(cell.putts);
    const hasPutts = cell.putts !== "" && cell.putts != null && !isNaN(putts);
    if (hasPutts) {
      totalPutts += putts; puttsCount += 1;
      const bucket = putts >= 4 ? "4+" : String(putts);
      if (puttsDist[bucket] != null) puttsDist[bucket] += 1;
    }
    if (h.par !== 3 && cell.shape) {
      firAttempts += 1;
      if (cell.shape === "fairway") firHit += 1;
      shapeCounts[cell.shape] = (shapeCounts[cell.shape] || 0) + 1;
    }
    if (h.par === 3 && cell.shape && par3ShapeCounts[cell.shape] != null) {
      par3ShapeCounts[cell.shape] += 1;
    }
    const gross = Number(cell.gross);
    const hasGross = cell.gross !== "" && cell.gross != null && !isNaN(gross);
    if (hasGross && hasPutts) {
      girAttempts += 1;
      if (gross - putts <= h.par - 2) girHit += 1;
    }
    if (hasGross) {
      const diff = gross - h.par;
      if (diff <= -2) strokesByType.eagle += 1;
      else if (diff === -1) strokesByType.birdie += 1;
      else if (diff === 0) strokesByType.par += 1;
      else if (diff === 1) strokesByType.bogey += 1;
      else if (diff === 2) strokesByType.dbl += 1;
      else strokesByType.worse += 1;
    }
    let n = cell.drivePenalty ? 1 : 0;
    (cell.extraShots || []).forEach((es) => { if (es.penalty) n += 1; });
    penaltyCount += n;
  });
  return {
    totalPutts, puttsCount, puttsDist,
    fir: firAttempts ? Math.round((100 * firHit) / firAttempts) : null, firHit, firAttempts,
    gir: girAttempts ? Math.round((100 * girHit) / girAttempts) : null, girHit, girAttempts,
    shapeCounts, par3ShapeCounts, strokesByType, penaltyCount,
  };
}
const SHAPE_COLOR = { left: C.flag, right: C.brass, fairway: C.turf, green: C.turf, long: C.team2, short: C.turfLight };

function ScoreBadge({ gross, par }) {
  if (gross == null || gross === "")
    return <span style={{ color: C.line }}>–</span>;
  const diff = gross - par;
  let border = "1px solid transparent";
  let radius = "4px";
  if (diff <= -2) { border = `2px double ${C.flag}`; radius = "50%"; }
  else if (diff === -1) { border = `2px solid ${C.flag}`; radius = "50%"; }
  else if (diff === 1) { border = `2px solid ${C.turf}`; radius = "3px"; }
  else if (diff >= 2) { border = `2px double ${C.turf}`; radius = "3px"; }
  return (
    <span
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 32, height: 32, border, borderRadius: radius, fontFamily: mono,
        fontWeight: 600, color: C.ink, fontSize: 15,
      }}
    >
      {gross}
    </span>
  );
}

function ShapeSelector({ par, value, onChange }) {
  /* par-3 tees also get "long"/"short" (16 Aug, per user request) alongside left/green/right —
     a par-3 miss isn't always sideways, it's very often just too much or too little club, and
     that was previously nowhere to record. Par 4/5 drives are unchanged (left/fairway/right only). */
  const opts = par === 3
    ? [["left", "L"], ["green", "GR"], ["right", "R"], ["long", "O"], ["short", "S"]]
    : [["left", "L"], ["fairway", "F"], ["right", "R"]];
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
      {opts.map(([v, label]) => (
        <button
          key={v}
          onClick={() => onChange(value === v ? null : v)}
          style={{
            fontSize: 14, padding: "10px 12px", minWidth: 40, minHeight: 40, boxSizing: "border-box",
            fontFamily: sans, fontWeight: 700, borderRadius: 5, cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center",
            border: `1px solid ${value === v ? C.fairway : C.line}`,
            background: value === v ? C.fairway : C.white,
            color: value === v ? C.white : C.turf,
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/* ---------- drive-distance map modal (leaflet) ---------- */
const teeIcon = new L.DivIcon({ className: "", html: `<div style="width:14px;height:14px;border-radius:50%;background:#FBF9F2;border:3px solid ${C.fairway};box-shadow:0 0 0 1px ${C.fairway};"></div>`, iconSize: [14, 14], iconAnchor: [7, 7] });
const greenIcon = new L.DivIcon({ className: "", html: `<div style="width:16px;height:16px;border-radius:50%;background:${C.turf};border:2px solid #FBF9F2;"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] });
const landingIcon = new L.DivIcon({ className: "", html: `<div style="width:16px;height:16px;border-radius:50%;background:${C.flag};border:2px solid #FBF9F2;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] });

/* on-map distance label (5 Nov) — a small pill showing a yardage number, placed directly on a
   bunker/hazard's front or back edge instead of (or alongside) a text list below the map. The
   inner div carries an optional `counterRotateDeg` so the TEXT stays upright regardless of
   whether its containing map is CSS-rotated — needed ONLY by DriveMapModal, which still rotates
   its map by spinning a plain wrapper div (its "line of attack" toggle); the wrapper rotation
   spins everything inside it, text included, so DriveMapModal passes its own `labelCounterRotate`
   to cancel that back out. HoleViewModal's map (RotatedSurveyMap, leaflet-rotate-based since the
   6 Nov migration) does NOT need this: leaflet-rotate's own L.Marker patch defaults every
   marker's `rotation`/`rotateWithView` to 0/false, so marker icons there are never rotated with
   the map bearing in the first place — passing a counter-rotation angle anyway (as this used to,
   left over from before the migration) just tilts otherwise-upright text by that same angle,
   which is exactly the "labels aren't horizontal" bug a user caught on 6 Nov. HoleViewModal now
   calls this with the default `counterRotateDeg = 0`, i.e. omits the argument entirely.
   `iconAnchor: [0,0]` + the inner `translate(-50%,-50%)` centers the pill exactly on the given
   lat/lon regardless of the pill's own (variable, text-length-dependent) rendered size. */
function distanceLabelIcon(text, counterRotateDeg = 0) {
  /* NOTE: this HTML string's own style attribute must stay single-quoted — `sans` (the app's
     shared font-family constant) contains literal double quotes around "Segoe UI", which would
     otherwise prematurely close a double-quoted attribute and silently truncate every property
     after font-family (background/padding/border-radius/box-shadow all included) — caught via a
     screenshot where the pill's background never actually rendered, just bare floating text. */
  return new L.DivIcon({
    className: "",
    html: `<div style='transform:translate(-50%,-50%) rotate(${counterRotateDeg}deg);background:rgba(20,20,16,0.8);color:#FBF9F2;font:700 11px -apple-system,BlinkMacSystemFont,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,0.45);'>${text}</div>`,
    iconSize: [0, 0],
    iconAnchor: [0, 0],
  });
}

/* front-edge ("can I clear it from here") and back-edge (fully past it) carry distance for one
   hazard polygon, measured from a single anchor point — shared by DriveMapModal's bunker/hazard
   labels and HoleViewModal's pre-shot survey (5 Nov). Returns null when there's nothing to
   measure from/to yet, so callers can simply .filter(Boolean) a mapped array of these. */
function hazardPolygonDistances(vertices, anchorLat, anchorLon) {
  if (anchorLat == null || !vertices?.length) return null;
  const front = nearestVertexFrom(anchorLat, anchorLon, vertices);
  const back = farthestVertexFrom(anchorLat, anchorLon, vertices);
  if (!front || !back) return null;
  return {
    front, back,
    frontYards: haversineYards(anchorLat, anchorLon, front.lat, front.lon),
    backYards: haversineYards(anchorLat, anchorLon, back.lat, back.lon),
  };
}
/* 14 Dec — the two "compute every bunker/hazard's distance at once, sorted nearest-first" wrapper
   functions that used to live here (bunkerCarryDistances/waterHazardCarryDistances) were removed:
   they only fed the always-on labels this round replaced with tap-to-reveal, and their sort-by-
   distance reordering is exactly why they're unsuitable for "which specific tapped shape is
   this" (see selectedHazardDistance below, which indexes hole.bunkers/hole.hazards directly
   instead). hazardPolygonDistances itself is unchanged and still does the actual per-shape math. */

/* 14 Dec — tap-to-reveal bunker/hazard distances, replacing the always-on labels (user's explicit
   choice via the "Replace always-on labels" option: too many pill labels cluttered/overlapped on
   courses with several bunkers near the green — see the user's screenshots showing garbled
   overlapping numbers near the green and several circled bunkers with no label at all nearby).
   `selected` is `{ type: "bunker" | "hazard", index }` or null — index is into hole.bunkers / hole.
   hazards directly, NOT into the sorted bunkerCarryDistances/waterHazardCarryDistances arrays
   (those are sorted by distance, so their own index order doesn't correspond to hole.bunkers'/
   hole.hazards' index order — using them here would show the wrong shape's distance after a tap). */
function selectedHazardDistance(selected, hole, anchorLat, anchorLon) {
  if (!selected) return null;
  if (selected.type === "bunker") {
    const vertices = (hole.bunkers || [])[selected.index];
    if (!vertices) return null;
    const d = hazardPolygonDistances(vertices, anchorLat, anchorLon);
    return d ? { ...d, kind: "bunker" } : null;
  }
  const hz = (hole.hazards || [])[selected.index];
  if (!hz) return null;
  const d = hazardPolygonDistances(hz.vertices, anchorLat, anchorLon);
  return d ? { ...d, kind: hz.kind } : null;
}
/* toggles a tap: tapping the already-selected shape again deselects it, tapping a different
   shape (bunker or hazard) replaces the selection — only ever one shape's distance shown at once. */
function toggleHazardSelection(prev, type, index) {
  if (prev && prev.type === type && prev.index === index) return null;
  return { type, index };
}

function MapClickCapture({ onPick, rotateDeg }) {
  /* useMapEvents registers its handler object once and does not appear to rebind it on every
     re-render (a stale-closure trap discovered while testing this, 16 Aug — clicks kept using
     whatever rotateDeg was in effect at first mount, silently ignoring later toggle changes). A
     ref sidesteps that entirely: the click handler always reads the CURRENT value at click time,
     regardless of when useMapEvents last captured its closure. */
  const rotateDegRef = useRef(rotateDeg);
  useEffect(() => { rotateDegRef.current = rotateDeg; }, [rotateDeg]);
  const map = useMapEvents({
    click(e) {
      const currentRotateDeg = rotateDegRef.current;
      if (!currentRotateDeg) { onPick(e.latlng); return; }
      /* the whole map container is visually rotated via a CSS transform (see DriveMapModal's
         "rotate to line" toggle, 16 Aug) — Leaflet itself has no idea it's rotated, so its own
         click->latlng math (based on the container's un-rotated pixel geometry) would be wrong
         here. Fix: recover the click's offset from the container's CENTER in screen space (the
         center is invariant under a CSS rotation, since rotation defaults to transform-origin:
         50% 50%), undo the rotation on that offset to get back to the map's own unrotated pixel
         space, then ask Leaflet for the lat/lng at that corrected point directly. */
      const rect = map.getContainer().getBoundingClientRect();
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      const dxScreen = e.originalEvent.clientX - cx, dyScreen = e.originalEvent.clientY - cy;
      const rad = (currentRotateDeg * Math.PI) / 180;
      const dxMap = dxScreen * Math.cos(rad) + dyScreen * Math.sin(rad);
      const dyMap = -dxScreen * Math.sin(rad) + dyScreen * Math.cos(rad);
      const size = map.getSize();
      onPick(map.containerPointToLatLng(L.point(size.x / 2 + dxMap, size.y / 2 + dyMap)));
    },
  });
  /* dragging/panning math also assumes an unrotated container, so it's disabled while rotated
     rather than shipping a map that pans in the wrong visual direction — zoom is unaffected
     (it's always centered, no directional math involved) and tap-to-place still works via the
     correction above. */
  useEffect(() => {
    if (rotateDeg) map.dragging.disable(); else map.dragging.enable();
    return () => map.dragging.enable();
  }, [rotateDeg, map]);
  return null;
}

function DriveMapModal({ hole, label, shotLabel, fromLat, fromLon, initialPos, distanceUnit, greenTarget = "back", onSetGreenTarget, onSave, onCancel }) {
  const [pos, setPos] = useState(initialPos || null);
  /* "rotate to line" (16 Aug) — off by default, since it's brand new and untested against a real
     device's touch/drag feel; the map otherwise renders north-up exactly as before. */
  const [rotateToLine, setRotateToLine] = useState(false);
  /* 14 Dec — tap-to-reveal selection (replaces the old always-on bunker/hazard labels; see
     selectedHazardDistance/toggleHazardSelection above). null until the golfer taps a shape. */
  const [selectedHazard, setSelectedHazard] = useState(null);
  const shotWord = shotLabel || "drive";
  /* "from" point to measure this shot's own distance from — the tee for the first shot on a
     hole, or wherever the previous shot was marked for anything after that (passed in by the
     caller via fromLat/fromLon; falls back to the tee for backward compatibility). */
  const anchorLat = fromLat ?? hole.teeLat;
  const anchorLon = fromLon ?? hole.teeLon;
  /* "front" or "back" of the green (per greenTarget/GreenTargetToggle, 14 Aug) recomputed live
     from wherever the ball was just marked — not a fixed point — since which edge counts as
     "front"/"back" depends on the angle of approach (see greenAimPoint). Before a spot is
     tapped there's no "from" position to recompute from yet, so the map/marker fall back to the
     hole's static point. */
  const aimGreen = pos ? greenAimPoint(pos.lat, pos.lng, hole, greenTarget) : (hole.greenLat != null ? { lat: hole.greenLat, lon: hole.greenLon } : null);
  const hasBoth = anchorLat != null && aimGreen != null;
  const center = hasBoth
    ? [(anchorLat + aimGreen.lat) / 2, (anchorLon + aimGreen.lon) / 2]
    : [anchorLat ?? aimGreen?.lat, anchorLon ?? aimGreen?.lon];
  const shotYards = pos && anchorLat != null ? haversineYards(anchorLat, anchorLon, pos.lat, pos.lng) : null;
  const remainYards = pos && aimGreen ? haversineYards(pos.lat, pos.lng, aimGreen.lat, aimGreen.lon) : null;
  const unitLabel = distanceUnit === "m" ? "m" : "yd";
  /* "line of attack" bearing (16 Aug): current position (the dropped/tapped pin, since that's
     the golfer's actual spot) toward the green — falls back to the anchor (tee/previous shot)
     when no pin is down yet, so the toggle is still useful before the first tap. Rotating the
     whole map by -bearing brings that direction to visually point "up", like a rangefinder. */
  const lineBearing = bearingDeg(pos?.lat ?? anchorLat, pos?.lng ?? anchorLon, aimGreen?.lat, aimGreen?.lon);
  const cssRotateDeg = rotateToLine && lineBearing != null ? -lineBearing : 0;
  /* on-map labels stay upright regardless of the current rotation toggle (5 Nov) — see
     distanceLabelIcon's own comment. */
  const labelCounterRotate = -cssRotateDeg;
  const mapUnit = distanceUnit === "m" ? "m" : "y";
  // 7 Nov — no more "is this actually in play for this hole" filtering (see parseOSMHoleElements'
  // note on why that whole per-hole-attribution idea was dropped). Every mapped bunker on the
  // course is shown; the map itself stays tightly zoomed near the shot anchor so anything far away
  // just doesn't appear, the same way a real distant bunker wouldn't be in frame.
  const inPlayBunkers = hole.bunkers || [];

  /* bunker/hazard carry distance (3 Nov; hazards added + moved on-map 5 Nov; 14 Dec — switched
     from always-on labels for every bunker/hazard to tap-to-reveal for just the selected one, per
     the user's explicit request after too many overlapping labels on courses with several
     bunkers near the green) — "front edge" (nearest polygon vertex, where the sand/water
     actually starts) and "back edge" (farthest vertex, i.e. what you'd need to clear to be fully
     past it) measured from the SAME anchor point as shotYards above (the tee, or wherever the
     previous shot landed) — this is "can I clear it from here", not "how far is it from where I
     just landed", so it's deliberately not tied to `pos`. */
  const selectedDist = selectedHazardDistance(selectedHazard, { ...hole, bunkers: inPlayBunkers }, anchorLat, anchorLon);
  const hasAnyHazards = inPlayBunkers.length > 0 || (hole.hazards || []).length > 0;

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }}>
      <div style={{ background: C.paper, borderRadius: 10, padding: 16, width: "100%", maxWidth: 480, maxHeight: "92vh", overflow: "auto" }}>
        <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 4 }}>Mark {label}'s {shotWord}</div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 10 }}>
          {initialPos ? "Pin dropped at your current GPS location — tap the map to adjust it, or just save it as-is." : "Tap the map where the ball landed."}
        </div>
        <div style={{ height: 320, borderRadius: 6, overflow: "hidden", border: `1px solid ${C.line}` }}>
          {/* the rotation transform lives on this plain wrapper div, NOT on MapContainer's own
             style prop (16 Aug fix) -- react-leaflet only applies MapContainer's style prop once,
             at initial mount, so later re-renders with a changed transform value were silently
             not reaching the DOM. A wrapper div's style is normal reactive React state, and CSS
             transforms on an ancestor rotate everything inside it (tiles, markers, the lot) the
             same way a transform on the Leaflet container itself would have. */}
          <div style={{ height: "100%", width: "100%", transform: cssRotateDeg ? `rotate(${cssRotateDeg}deg)` : undefined, transition: "transform 0.25s ease" }}>
            <MapContainer center={center} zoom={17} style={{ height: "100%", width: "100%" }}>
              <TileLayer
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
                attribution="Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community"
              />
              {/* bunkers/hazards (3 Nov) — bunkers use the existing C.brass accent (close enough
                 to sand at low opacity, and keeps this map on the app's own palette); hazards
                 use a literal steel-blue since the palette has no water-ish color defined — a
                 one-off map overlay color, not a UI chrome color, so it doesn't need to be in C.
                 14 Dec — each is now tappable: click toggles it as the selected hazard (see
                 selectedHazard state above), and stopPropagation is required here specifically
                 because MapClickCapture otherwise treats ANY map click as "drop the shot pin
                 here" — without it, tapping a bunker would both select it AND move the pin. */}
              {inPlayBunkers.map((vertices, i) => (
                <Polygon
                  key={`bunker-${i}`}
                  positions={vertices.map((p) => [p.lat, p.lon])}
                  pathOptions={{
                    color: C.brass, weight: selectedHazard?.type === "bunker" && selectedHazard.index === i ? 3 : 1,
                    fillColor: C.brass, fillOpacity: 0.45,
                  }}
                  eventHandlers={{ click: (e) => { L.DomEvent.stopPropagation(e); setSelectedHazard((prev) => toggleHazardSelection(prev, "bunker", i)); } }}
                />
              ))}
              {(hole.hazards || []).map((hz, i) => (
                <Polygon
                  key={`hazard-${i}`}
                  positions={hz.vertices.map((p) => [p.lat, p.lon])}
                  pathOptions={{
                    color: "#2f6f8f", weight: selectedHazard?.type === "hazard" && selectedHazard.index === i ? 3 : 1,
                    fillColor: "#2f6f8f", fillOpacity: 0.4,
                  }}
                  eventHandlers={{ click: (e) => { L.DomEvent.stopPropagation(e); setSelectedHazard((prev) => toggleHazardSelection(prev, "hazard", i)); } }}
                />
              ))}
              {/* front/back carry-distance labels (5 Nov; 14 Dec — only for the tapped shape, not
                 every bunker/hazard — see selectedDist above). */}
              {selectedDist && (
                <React.Fragment>
                  <Marker position={[selectedDist.front.lat, selectedDist.front.lon]} icon={distanceLabelIcon(`${Math.round(displayDistance(selectedDist.frontYards, distanceUnit))}${mapUnit}`, labelCounterRotate)} />
                  <Marker position={[selectedDist.back.lat, selectedDist.back.lon]} icon={distanceLabelIcon(`${Math.round(displayDistance(selectedDist.backYards, distanceUnit))}${mapUnit}`, labelCounterRotate)} />
                </React.Fragment>
              )}
              {anchorLat != null && <Marker position={[anchorLat, anchorLon]} icon={teeIcon} />}
              {aimGreen && <Marker position={[aimGreen.lat, aimGreen.lon]} icon={greenIcon} />}
              {pos && <Marker position={pos} icon={landingIcon} />}
              <MapClickCapture onPick={setPos} rotateDeg={cssRotateDeg} />
            </MapContainer>
          </div>
        </div>
        {hasAnyHazards && (
          <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 6 }}>
            {selectedDist
              ? `⛳ Front/back carry distance to this ${selectedDist.kind === "bunker" ? "bunker" : "hazard"} from ${fromLat != null ? "your previous shot" : "the tee"} — tap it again to hide.`
              : "⛳ Tap a bunker or hazard on the map to see its front/back carry distance."}
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          <button
            onClick={() => setRotateToLine((v) => !v)}
            disabled={lineBearing == null}
            style={{
              fontSize: 10.5, fontFamily: sans, fontWeight: 700, padding: "4px 9px", borderRadius: 5, cursor: lineBearing == null ? "default" : "pointer",
              border: `1px solid ${rotateToLine ? C.fairway : C.line}`,
              background: rotateToLine ? C.fairway : C.white,
              color: rotateToLine ? C.white : lineBearing == null ? C.line : C.turf,
            }}
          >
            🧭 {rotateToLine ? "Line-up" : "North-up"}
          </button>
          {rotateToLine && (
            <span style={{ fontSize: 10, fontFamily: sans, color: C.turf }}>Map dragging is off while rotated — tap to place, pinch/scroll to zoom.</span>
          )}
        </div>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, margin: "8px 0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <span>
            <span style={{ color: C.fairway, fontWeight: 700 }}>◎</span> {fromLat != null ? "Previous shot" : "Tee"} &nbsp;·&nbsp; <span style={{ color: C.turf, fontWeight: 700 }}>●</span> Green &nbsp;·&nbsp; <span style={{ color: C.flag, fontWeight: 700 }}>●</span> Where you tapped
          </span>
          {hole.greenPolygon?.length > 0 && <GreenTargetToggle value={greenTarget} onChange={onSetGreenTarget} />}
        </div>
        {pos ? (
          <div style={{ fontFamily: mono, fontSize: 14, color: C.ink, marginBottom: 10 }}>
            {shotYards != null && <>This shot: <b>{Math.round(displayDistance(shotYards, distanceUnit))} {unitLabel}</b></>}
            {shotYards != null && remainYards != null && " · "}
            {remainYards != null && <>Remaining to {hole.greenPolygon?.length > 0 ? `${greenTarget} of green` : "green"}: <b>{Math.round(displayDistance(remainYards, distanceUnit))} {unitLabel}</b></>}
          </div>
        ) : (
          <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 10 }}>No spot marked yet.</div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button style={btnGhost} onClick={onCancel}>Cancel</button>
          <button style={btnPrimary} disabled={!pos} onClick={() => onSave(shotYards != null ? Math.round(shotYards) : null, pos.lat, pos.lng, remainYards)}>Save</button>
        </div>
      </div>
    </div>
  );
}

/* 6 Nov — read-only rotated map wrapper for GreenViewModal/HoleViewModal. Originally built as a
   CSS-rotated wrapper div around an otherwise-unrotated Leaflet map, which fixed the "always
   rotated" orientation from earlier the same day but introduced two real bugs on a real device:
   grey corners at non-90°-multiple bearings (fixed with an oversized diagonal square, see git
   history), and — reported by the user right after that fix shipped — panning that "seems
   inverted." Root cause of the inversion: Leaflet computes drag deltas from raw screen-space
   mouse/touch coordinates, then applies the resulting translation to a DOM subtree that was
   ALREADY nested inside a rotated ancestor — so the translation effectively gets rotated a SECOND
   time, meaning the content visibly moves in a different direction than the finger/mouse dragged
   it. That's an inherent limitation of rotating a rotation-UNAWARE map library via CSS; no amount
   of patching the wrapper fixes it.
   Replaced with `leaflet-rotate` (see the `ensureLeafletRotate` loader above), which patches
   Leaflet's own Map class to understand bearing directly — drag deltas, pinch-zoom, marker/
   polygon projection and fitBounds are all computed WITH the rotation baked in, so panning feels
   natural regardless of bearing, with no wrapper-div trick needed at all (confirmed via a
   standalone prototype: tile coverage, drag direction, and corner coverage all check out).
   Two non-obvious things this plugin requires, both load-bearing (figuratively) for this to work:
   1. `map.setBearing()` can't be called until the map already has a view (center+zoom) — calling
      it as part of react-leaflet's declarative `bounds`-prop mount crashes with "Set map center
      and zoom first." So this mounts with a plain placeholder center/zoom, then an effect
      (FitBearingView below) calls setBearing() then sets the real view imperatively once the map
      instance exists.
   2. leaflet-rotate's bearing is the raw clockwise CSS rotate() angle applied to its internal
      rotate-pane — NOT the Mapbox-GL-style "compass direction pointing up" convention one might
      expect from the word "bearing." Empirically (confirmed in the standalone prototype: passing
      the raw tee→green compass bearing rotated the green marker further AWAY from vertical, not
      toward it), what actually puts "bearing" at the top of the screen is its NEGATION — the same
      sign flip this file already uses elsewhere as `cssRotateDeg = -bearing`.
   leaflet-rotate's own fitBounds() also turned out to be noticeably conservative under rotation in
   testing (it fit a hole's bounding box into well under half the available space) — likely because
   it fits the full unrotated lat/lon bounding rectangle's rotated footprint rather than the
   tightest rotated-frame bbox of the actual points. So the zoom/center here are instead computed
   directly via the same projectLocal rotation math the SVG diagram view already uses (see
   computeTightView below), which fits tightly by construction and needs no plugin cooperation. */
function RotatedSurveyMap({ points, singlePointZoom = 17, bearing, padding = 24, maxZoom = 22, children }) {
  const [rotateReady, setRotateReady] = useState(() => typeof L.Map.prototype.setBearing === "function");
  useEffect(() => {
    if (rotateReady) return;
    let cancelled = false;
    ensureLeafletRotate().then(() => { if (!cancelled) setRotateReady(true); });
    return () => { cancelled = true; };
  }, [rotateReady]);

  const normPoints = (points || [])
    .map((p) => (Array.isArray(p) ? { lat: p[0], lon: p[1] } : p))
    .filter((p) => p && p.lat != null && p.lon != null);
  if (!normPoints.length) return null;
  const origin = normPoints[0];

  if (!rotateReady) {
    // leaflet-rotate loads as a dynamic import so it can set up `window.L` first (see
    // ensureLeafletRotate's own comment) -- in production this resolves on the same tick, well
    // before a person could possibly open a map modal, so this placeholder is not expected to be
    // visible in practice; it exists purely so a map is never rendered rotation-unaware.
    return <div style={{ height: "100%", width: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: C.turf, fontFamily: sans, fontSize: 12 }}>Loading map…</div>;
  }

  return (
    <MapContainer
      center={[origin.lat, origin.lon]}
      zoom={singlePointZoom}
      rotate={true}
      bearing={0}
      rotateControl={false}
      touchRotate={false}
      maxZoom={maxZoom}
      zoomSnap={0.1}
      zoomDelta={0.1}
      style={{ height: "100%", width: "100%" }}
    >
      <FitBearingView points={normPoints} origin={origin} bearing={bearing} singlePointZoom={singlePointZoom} padding={padding} maxZoom={maxZoom} />
      {children}
    </MapContainer>
  );
}

function FitBearingView({ points, origin, bearing, singlePointZoom, padding, maxZoom }) {
  const map = useMap();
  useEffect(() => {
    map.setBearing(bearing != null ? -bearing : 0);
    if (points.length < 2) {
      map.setView([origin.lat, origin.lon], singlePointZoom, { animate: false });
      return;
    }
    const size = map.getSize();
    const availW = Math.max(size.x - padding * 2, 20);
    const availH = Math.max(size.y - padding * 2, 20);
    const { center, zoom } = computeTightView(points, origin.lat, origin.lon, bearing || 0, availW, availH);
    map.setView([center.lat, center.lon], Math.max(10, Math.min(maxZoom, zoom)), { animate: false });
    // runs once per mount, deliberately not re-fitting on every incidental map-instance change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);
  return null;
}

/* 16 Aug — a focused, read-only close-up of just the green, requested after the DriveMapModal's
   "rotate to line" toggle turned out not to be what the user actually wanted there: they liked
   the rotation itself but wanted it applied to a tight zoomed-in view of the green alone (for
   planning the approach), not the full tee-to-green overview used for marking a shot. Fits the
   map to the green polygon's own bounding box (padded slightly) when OpenStreetMap has one for
   this hole; falls back to a fixed close zoom centered on the hole's single green point when it
   doesn't (most courses aren't mapped to full-polygon detail). Always rotated so the line from
   the current position to the green points "up" — no toggle, since that's the entire point of
   this view (DriveMapModal's separate north-up/line-up toggle is unaffected by this addition). */
function GreenViewModal({ hole, fromLat, fromLon, distanceUnit, onClose }) {
  const hasPolygon = hole.greenPolygon?.length > 2;
  const greenLat = hole.greenLat, greenLon = hole.greenLon;
  const unitLabel = distanceUnit === "m" ? "m" : "yd";
  const bounds = hasPolygon ? L.latLngBounds(hole.greenPolygon.map((p) => [p.lat, p.lon])) : null;
  const centerLat = hasPolygon ? bounds.getCenter().lat : greenLat;
  const centerLon = hasPolygon ? bounds.getCenter().lng : greenLon;
  const bearing = bearingDeg(fromLat, fromLon, centerLat, centerLon);
  const distanceToGreen = fromLat != null && centerLat != null ? haversineYards(fromLat, fromLon, centerLat, centerLon) : null;
  const greenPoints = hasPolygon
    ? hole.greenPolygon.map((p) => ({ lat: p.lat, lon: p.lon }))
    : (greenLat != null ? [{ lat: greenLat, lon: greenLon }] : []);

  if (greenLat == null && !hasPolygon) {
    return (
      <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }} onClick={onClose}>
        <div style={{ background: C.paper, borderRadius: 10, padding: 16, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 8 }}>Green view unavailable</div>
          <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginBottom: 14 }}>This hole doesn't have any green location data yet — add it via a course search/refresh, or mark it manually in Courses.</div>
          <button style={btnPrimary} onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }}>
      {/* 16 Dec — dropped the explanatory caption text and the full-width bottom Close button
         (per the user's explicit request to maximize the actual map area) in favor of a small
         corner ✕, and switched from an auto-height card to the same "fill most of the viewport,
         flex column" layout HoleViewModal already uses (5 Nov) — more vertical room for the map
         means less pinch-zooming needed to make out bunker/green detail. */}
      <div style={{ background: C.paper, borderRadius: 10, padding: 16, width: "100%", maxWidth: 480, height: "92vh", maxHeight: "92vh", display: "flex", flexDirection: "column", overflow: "hidden", position: "relative" }}>
        <button
          onClick={onClose}
          aria-label="Close"
          style={{
            position: "absolute", top: 10, right: 10, zIndex: 10, width: 30, height: 30, borderRadius: "50%",
            border: "none", background: "rgba(20,20,16,0.55)", color: C.white, fontSize: 16, lineHeight: "30px",
            textAlign: "center", cursor: "pointer", padding: 0,
          }}
        >
          ✕
        </button>
        <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 10, flexShrink: 0, paddingRight: 36 }}>Hole {hole.number} — green view</div>
        <div style={{ flex: 1, minHeight: 0, borderRadius: 6, overflow: "hidden", border: `1px solid ${C.line}`, position: "relative" }}>
          {bearing != null && (
            <div style={{ position: "absolute", top: 6, left: "50%", transform: "translateX(-50%)", zIndex: 500, fontSize: 18, color: C.white, textShadow: "0 1px 3px rgba(0,0,0,0.6)", pointerEvents: "none" }}>⬆</div>
          )}
          <RotatedSurveyMap
            points={greenPoints}
            singlePointZoom={20}
            bearing={bearing}
            padding={10}
          >
            <TileLayer
              url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
              attribution="Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community"
              maxNativeZoom={19}
              maxZoom={22}
            />
            {hasPolygon && <Polygon positions={hole.greenPolygon.map((p) => [p.lat, p.lon])} pathOptions={{ color: C.white, weight: 2, fillColor: C.turf, fillOpacity: 0.35 }} />}
            {greenLat != null && <Marker position={[greenLat, greenLon]} icon={greenIcon} />}
          </RotatedSurveyMap>
        </div>
        {distanceToGreen != null && (
          <div style={{ fontFamily: mono, fontSize: 14, color: C.ink, marginTop: 10, flexShrink: 0 }}>
            Distance to green centre: <b>{Math.round(displayDistance(distanceToGreen, distanceUnit))} {unitLabel}</b>
          </div>
        )}
      </div>
    </div>
  );
}

/* 5 Nov — local flat-earth projection for HoleDiagramVector below: converts a lat/lon into
   metres east/north of an origin point, then rotates so the given compass bearing (tee->green)
   points straight "up" in screen terms (y-down, like SVG/canvas) — independent of which way the
   hole actually plays on a real map. A single hole never spans more than a few hundred metres, so
   the flat-earth approximation (no great-circle math) is well within the precision this needs.
   Rotating by +bearing (standard CCW math convention) aligns the tee->green compass direction
   with (0,1)-"up"; this is the mirror image of cssRotateDeg (= -bearing) used elsewhere in this
   file for CSS `rotate()`, which spins clockwise for positive values — same physical rotation,
   opposite sign convention, because CSS and standard math rotate opposite ways. */
function projectLocal(lat, lon, originLat, originLon, bearingDegVal) {
  const mPerDegLat = 110540;
  const mPerDegLon = 111320 * Math.cos((originLat * Math.PI) / 180);
  const yM = (lat - originLat) * mPerDegLat; // metres north of origin
  const xM = (lon - originLon) * mPerDegLon; // metres east of origin
  const rad = ((bearingDegVal || 0) * Math.PI) / 180;
  const rotX = xM * Math.cos(rad) - yM * Math.sin(rad);
  const rotY = xM * Math.sin(rad) + yM * Math.cos(rad);
  return { x: rotX, y: -rotY }; // "up" (toward the green) is negative y in screen/SVG terms
}
/* 6 Nov — projectLocal's inverse: given a point in its already-rotated local-metres frame, recover
   the lat/lon. Used by computeTightView below to turn a computed bbox center back into a real
   coordinate for map.setView(). The forward transform's 2x2 part is a pure rotation matrix, whose
   inverse is just its transpose — no matrix inversion needed. */
function unprojectLocal(x, yScreen, originLat, originLon, bearingDegVal) {
  const mPerDegLat = 110540;
  const mPerDegLon = 111320 * Math.cos((originLat * Math.PI) / 180);
  const rotX = x, rotY = -yScreen;
  const rad = ((bearingDegVal || 0) * Math.PI) / 180;
  const xM = rotX * Math.cos(rad) + rotY * Math.sin(rad);
  const yM = -rotX * Math.sin(rad) + rotY * Math.cos(rad);
  return { lat: originLat + yM / mPerDegLat, lon: originLon + xM / mPerDegLon };
}
/* 6 Nov — the tight-fit replacement for leaflet-rotate's own (empirically conservative, see
   RotatedSurveyMap's comment) fitBounds(). Projects every point into the already-bearing-rotated
   local-metres frame via projectLocal, finds the bounding box THERE (so the box is tight against
   the actual rotated footprint, not the rotated footprint of an unrotated lat/lon bbox, which is
   larger), and computes the Leaflet zoom level that fits that box's width/height into the given
   pixel box. Needs the ground-meters-per-pixel relationship, which (because Leaflet's resolution
   formula is defined in projected Web Mercator meters, not real ground meters) depends on
   latitude: real ground meters = projected meters * cos(latitude), hence the cosLat factor. */
function computeTightView(points, originLat, originLon, bearingDegVal, availW, availH) {
  const local = points.map((p) => projectLocal(p.lat, p.lon, originLat, originLon, bearingDegVal));
  const xs = local.map((p) => p.x), ys = local.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const xSpan = Math.max(maxX - minX, 1), ySpan = Math.max(maxY - minY, 1);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const center = unprojectLocal(cx, cy, originLat, originLon, bearingDegVal);
  const cosLat = Math.cos((originLat * Math.PI) / 180);
  const zForX = Math.log2((156543.03392804097 * cosLat * availW) / xSpan);
  const zForY = Math.log2((156543.03392804097 * cosLat * availH) / ySpan);
  return { center, zoom: Math.min(zForX, zForY) };
}

/* 5 Nov — vector/diagram alternative to the satellite HoleViewModal, toggled from within it.
   Draws fairway/green/bunker/hazard shapes as flat SVG polygons instead of loading map tiles —
   a yardage-book-style diagram rather than a photo. Fairway coverage in OpenStreetMap is sparser
   than bunkers/hazards/green (most mappers who tag hazards still skip fairways), so a hole with
   no fairway polygon still renders fine here, just without that one shape — same "null is the
   common case, not an error" treatment bunkers/hazards already get. Needs a tee point to anchor
   the projection; a hole with only a green mapped (no tee) can't be diagrammed this way, which is
   a real but rare edge case (same one HoleViewModal's own north-up fallback already handles for
   rotation). No Leaflet/tiles at all, so unlike the satellite view this renders identically with
   no network access — including in this project's own sandboxed test runs. */
function HoleDiagramVector({ hole, bearing, distanceUnit, anchorLat, anchorLon, selected, onSelect }) {
  const mapUnit = distanceUnit === "m" ? "m" : "y";
  if (hole.teeLat == null) {
    return (
      <div style={{ height: "100%", width: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, textAlign: "center", fontFamily: sans, fontSize: 12.5, color: C.turf, background: "#D7D2BE" }}>
        No tee point mapped for this hole yet — the diagram needs one to orient itself.
      </div>
    );
  }
  const originLat = hole.teeLat, originLon = hole.teeLon;
  const proj = (lat, lon) => projectLocal(lat, lon, originLat, originLon, bearing || 0);
  const hasGreenPolygon = hole.greenPolygon?.length > 2;

  const teeP = proj(hole.teeLat, hole.teeLon);
  const greenPolyPts = hasGreenPolygon ? hole.greenPolygon.map((p) => proj(p.lat, p.lon)) : null;
  // drawn whenever a green point exists, same as the satellite view's own green Marker — even
  // with a polygon shaded in, this is the actual reference point distances are measured to
  // (which can be the polygon's back edge, not its centroid), so it's worth marking separately.
  const greenPointP = hole.greenLat != null ? proj(hole.greenLat, hole.greenLon) : null;
  const fairwayPolys = (hole.fairways || []).map((vertices) => vertices.map((p) => proj(p.lat, p.lon)));
  const bunkerPolys = (hole.bunkers || []).map((vertices) => vertices.map((p) => proj(p.lat, p.lon)));
  const hazardPolys = (hole.hazards || []).map((hz) => hz.vertices.map((p) => proj(p.lat, p.lon)));

  // 7 Nov — viewBox sizing comes from tee+green ONLY, not from fairway/bunker/hazard extents (see
  // parseOSMHoleElements' note on why per-hole attribution was dropped). Every mapped bunker/
  // hazard/fairway on the course is still drawn above/below via fairwayPolys/bunkerPolys/
  // hazardPolys regardless of whether they fall inside this viewBox — the user explicitly asked to
  // keep this view exactly as tight as it already was and accept that an unrelated shape might get
  // cropped by the SVG's own viewBox clipping (or, near the edges, partially show), rather than
  // having the frame expand to fit the whole course's scatter of features.
  const allPts = [teeP, ...(greenPolyPts || (greenPointP ? [greenPointP] : []))];
  const xs = allPts.map((p) => p.x), ys = allPts.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const spanX = Math.max(maxX - minX, 1), spanY = Math.max(maxY - minY, 1);
  const pad = Math.max(10, Math.max(spanX, spanY) * 0.12);
  const vbX = minX - pad, vbY = minY - pad, vbW = spanX + pad * 2, vbH = spanY + pad * 2;
  const toSvgPoints = (pts) => pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  /* every on-diagram size is scaled from the viewBox's own span (metres), not fixed pixels — a
     fixed stroke/font would look like a hairline on a 550m par 5 and comically thick on an 80m
     tight-cropped green; ~300m is treated as the "normal" reference hole length. */
  const unitScale = Math.max(spanX, spanY) / 300;
  const strokeW = Math.max(0.6, 1.1 * unitScale);
  const fontSize = Math.max(7.5, 12 * unitScale);

  function DistLabel({ x, y, text }) {
    const w = text.length * fontSize * 0.64 + fontSize;
    const h = fontSize * 1.7;
    return (
      <g>
        <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={h * 0.25} fill="rgba(20,20,16,0.82)" />
        <text x={x} y={y} fontSize={fontSize} fill="#FBF9F2" fontWeight={700} fontFamily={sans} textAnchor="middle" dominantBaseline="central">{text}</text>
      </g>
    );
  }

  return (
    <svg viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`} width="100%" height="100%" preserveAspectRatio="xMidYMid meet" style={{ display: "block", background: "#D7D2BE" }}>
      {fairwayPolys.map((pts, i) => (
        <polygon key={`fw-${i}`} points={toSvgPoints(pts)} fill="#9DBE7E" stroke="#7FA05E" strokeWidth={strokeW} />
      ))}
      {/* 14 Dec — tappable bunkers/hazards, replacing the old always-on DistLabel-per-shape
         rendering (see HoleViewModal's shared selectedHazard state). bunkerPolys/hazardPolys are
         indexed directly against hole.bunkers/hole.hazards (no sorting, unlike the old
         bunkerCarryDistances/waterHazardCarryDistances arrays), so `i` here is the same index
         `onSelect` needs — no remapping required. A plain SVG onClick is enough here (no
         stopPropagation needed, unlike DriveMapModal's Leaflet Polygons): this diagram has no
         underlying click-to-place behavior to fight with. */}
      {bunkerPolys.map((pts, i) => (
        <polygon
          key={`bk-${i}`} points={toSvgPoints(pts)} fill={C.brass} stroke={C.brass}
          strokeWidth={selected?.type === "bunker" && selected.index === i ? strokeW * 2.5 : strokeW}
          fillOpacity={0.9} style={{ cursor: "pointer" }}
          onClick={() => onSelect((prev) => toggleHazardSelection(prev, "bunker", i))}
        />
      ))}
      {hazardPolys.map((pts, i) => (
        <polygon
          key={`hz-${i}`} points={toSvgPoints(pts)} fill="#2f6f8f" stroke="#2f6f8f"
          strokeWidth={selected?.type === "hazard" && selected.index === i ? strokeW * 2.5 : strokeW}
          fillOpacity={0.85} style={{ cursor: "pointer" }}
          onClick={() => onSelect((prev) => toggleHazardSelection(prev, "hazard", i))}
        />
      ))}
      {greenPolyPts && <polygon points={toSvgPoints(greenPolyPts)} fill={C.turf} stroke="#FBF9F2" strokeWidth={strokeW * 1.6} />}
      {(() => {
        const d = selectedHazardDistance(selected, hole, anchorLat, anchorLon);
        if (!d) return null;
        const fp = proj(d.front.lat, d.front.lon), bp = proj(d.back.lat, d.back.lon);
        return (
          <React.Fragment>
            <DistLabel x={fp.x} y={fp.y} text={`${Math.round(displayDistance(d.frontYards, distanceUnit))}${mapUnit}`} />
            <DistLabel x={bp.x} y={bp.y} text={`${Math.round(displayDistance(d.backYards, distanceUnit))}${mapUnit}`} />
          </React.Fragment>
        );
      })()}
      <circle cx={teeP.x} cy={teeP.y} r={fontSize * 0.5} fill="#FBF9F2" stroke={C.fairway} strokeWidth={strokeW * 1.6} />
      {greenPointP && <circle cx={greenPointP.x} cy={greenPointP.y} r={fontSize * 0.55} fill={C.turf} stroke="#FBF9F2" strokeWidth={strokeW} />}
    </svg>
  );
}

/* 5 Nov — a read-only survey of the WHOLE hole (tee through to the green, including every mapped
   bunker/hazard along the way), requested specifically so bunkers that come into play off the tee
   can be checked before a shot has been marked at all — unlike DriveMapModal (which only exists
   once you're actively marking a shot) and GreenViewModal (deliberately tight-cropped to just the
   green), this one fits the whole hole in frame. Read-only, same reasoning as GreenViewModal: no
   click handling needed, so none of DriveMapModal's rotated-click-coordinate-correction math is
   needed here either — only the rotation transform itself, reusing the same wrapper-div pattern.
   Always rotated to the line of attack when a bearing exists, same as GreenViewModal, no toggle. */
function HoleViewModal({ hole, fromLat, fromLon, distanceUnit, onClose }) {
  const [viewMode, setViewMode] = useState("satellite"); // "satellite" | "diagram" (5 Nov)
  /* 14 Dec — tap-to-reveal selection, lifted up here (rather than owned separately by the
     satellite JSX and HoleDiagramVector) so the selected bunker/hazard survives the Satellite/
     Diagram toggle instead of resetting every time the user switches views. */
  const [selectedHazard, setSelectedHazard] = useState(null);
  const anchorLat = fromLat ?? hole.teeLat;
  const anchorLon = fromLon ?? hole.teeLon;
  const unitLabel = distanceUnit === "m" ? "m" : "yd";
  const mapUnit = distanceUnit === "m" ? "m" : "y";

  const hasGreenPolygon = hole.greenPolygon?.length > 2;
  const greenCenterLat = hasGreenPolygon ? L.latLngBounds(hole.greenPolygon.map((p) => [p.lat, p.lon])).getCenter().lat : hole.greenLat;
  const greenCenterLon = hasGreenPolygon ? L.latLngBounds(hole.greenPolygon.map((p) => [p.lat, p.lon])).getCenter().lng : hole.greenLon;

  /* 5 Nov — deliberately NOT based on the live GPS anchor any more: this used to rotate as the
     golfer moved around (bearingDeg(anchorLat, anchorLon, ...)), which the user reported as
     unwanted "auto rotate." This view now always orients tee-to-green using the hole's own fixed
     points, so it's a static diagram — tee at the bottom, green at the top — that never moves
     while the modal is open, regardless of where the golfer is standing. Falls back to north-up
     only when one of tee/green is genuinely missing (the View hole button itself only needs one
     of the two, so that's a real, if rare, case). Computed before boundsPoints below (moved
     ahead 6 Nov) since the bunker in-play filter needs it. */
  const bearing = (hole.teeLat != null && greenCenterLat != null)
    ? bearingDeg(hole.teeLat, hole.teeLon, greenCenterLat, greenCenterLon)
    : null;
  /* 6 Nov (leaflet-rotate round) — this view's map is RotatedSurveyMap, which rotates via
     leaflet-rotate's own map.setBearing(), not a CSS-rotated wrapper div. leaflet-rotate's
     L.Marker patch defaults every marker's `rotation`/`rotateWithView` to false/0, so marker
     icons (including these distanceLabelIcon pills, which are plain Markers) already stay
     screen-upright on their own — unlike the old wrapper-div technique, nothing here rotates
     them, so nothing needs to counter-rotate them back. Passing a non-zero angle into
     distanceLabelIcon would do the opposite of what's wanted: it'd tilt otherwise-upright text
     BY that angle (this is what the user saw — a leftover `labelCounterRotate = bearing` value
     from the pre-leaflet-rotate implementation, still being passed in here after the 6 Nov
     migration even though the thing it used to counteract — the wrapper div's own rotation — no
     longer exists). DriveMapModal is unaffected: it still uses the old CSS-rotated-wrapper
     technique (see its own cssRotateDeg above), where counter-rotating labels is still correct
     and still needed. */
  const distanceToGreen = anchorLat != null && greenCenterLat != null ? haversineYards(anchorLat, anchorLon, greenCenterLat, greenCenterLon) : null;

  // 7 Nov — no more per-hole "in play" filtering (see parseOSMHoleElements' note on why that
  // whole bunker/hazard-to-hole attribution idea was dropped at the user's explicit request).
  // Every mapped bunker/hazard/fairway on the course is shown, unfiltered, in both sub-views.
  const holeForDisplay = hole;

  /* bounds cover ONLY the tee and green (polygon or point) — deliberately NOT bunker/hazard
     vertices any more (7 Nov). With every course bunker/hazard now shown rather than just this
     hole's own, including their vertices here would blow the view out to fit the whole course's
     scatter of bunkers instead of staying tight on this hole; the user explicitly asked to keep
     this fit exactly as tight as it already was and just accept that an unrelated bunker might
     happen to fall in frame near the edges, rather than the view trying to reason about which
     bunkers "belong" here at all. */
  const boundsPoints = [];
  if (hole.teeLat != null) boundsPoints.push([hole.teeLat, hole.teeLon]);
  if (hasGreenPolygon) hole.greenPolygon.forEach((p) => boundsPoints.push([p.lat, p.lon]));
  else if (hole.greenLat != null) boundsPoints.push([hole.greenLat, hole.greenLon]);
  const bounds = boundsPoints.length > 1 ? L.latLngBounds(boundsPoints) : null;
  const singlePoint = boundsPoints.length === 1 ? boundsPoints[0] : null;

  /* 14 Dec — tap-to-reveal: only the currently-selected bunker/hazard gets a distance computed
     (see selectedHazardDistance above), replacing the old always-on bunkerDistances/
     hazardDistances arrays computed for every mapped shape. */
  const selectedDist = selectedHazardDistance(selectedHazard, holeForDisplay, anchorLat, anchorLon);

  if (!bounds && !singlePoint) {
    return (
      <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }} onClick={onClose}>
        <div style={{ background: C.paper, borderRadius: 10, padding: 16, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 8 }}>Hole view unavailable</div>
          <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginBottom: 14 }}>This hole doesn't have any tee or green location data yet — add it via a course search/refresh, or mark it manually in Courses.</div>
          <button style={btnPrimary} onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }}>
      {/* 5 Nov — flex column filling most of the viewport height (was a fixed-height card with a
         340px map box): the user asked for the map itself to be "as big as possible but still
         fit the screen," in portrait, tee fixed at the bottom and green at the top. Leaflet's own
         fitBounds already picks the highest zoom that fits the given bounds in whatever pixel box
         it's given, so handing it a near-full-height box (flex: 1 below, instead of a fixed 340px)
         is what actually buys the bigger/more-zoomed-in view — no bounds-fitting math to change. */}
      {/* 16 Dec — dropped the explanatory caption text, the tap-a-bunker hint line, and the
         full-width bottom Close button (per the user's explicit request to maximize the actual
         map area — the on-map distance pills already say what the numbers mean, so the hint text
         was redundant) in favor of a small corner ✕, matching the same change on GreenViewModal. */}
      <div style={{ background: C.paper, borderRadius: 10, padding: 16, width: "100%", maxWidth: 480, height: "92vh", maxHeight: "92vh", display: "flex", flexDirection: "column", overflow: "hidden", position: "relative" }}>
        <button
          onClick={onClose}
          aria-label="Close"
          style={{
            position: "absolute", top: 10, right: 10, zIndex: 10, width: 30, height: 30, borderRadius: "50%",
            border: "none", background: "rgba(20,20,16,0.55)", color: C.white, fontSize: 16, lineHeight: "30px",
            textAlign: "center", cursor: "pointer", padding: 0,
          }}
        >
          ✕
        </button>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10, flexShrink: 0, paddingRight: 36 }}>
          <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway }}>Hole {hole.number} — hole view</div>
          {/* 5 Nov — Satellite/Diagram toggle: the vector diagram draws fairway/green/bunker/
             hazard shapes as flat shapes instead of loading map tiles, like a yardage-book page
             rather than a photo. Same segmented-control look as GreenTargetToggle elsewhere. */}
          <div style={{ display: "inline-flex", border: `1px solid ${C.line}`, borderRadius: 5, overflow: "hidden", flexShrink: 0 }}>
            {["satellite", "diagram"].map((opt) => (
              <button
                key={opt}
                onClick={() => setViewMode(opt)}
                style={{
                  fontSize: 12, fontFamily: sans, fontWeight: 700, cursor: "pointer", border: "none",
                  textTransform: "capitalize", padding: "6px 10px",
                  background: viewMode === opt ? C.fairway : C.white,
                  color: viewMode === opt ? C.white : C.turf,
                }}
              >
                {opt}
              </button>
            ))}
          </div>
        </div>
        <div style={{ flex: 1, minHeight: 0, borderRadius: 6, overflow: "hidden", border: `1px solid ${C.line}`, position: "relative" }}>
          {bearing != null && (
            <div style={{ position: "absolute", top: 6, left: "50%", transform: "translateX(-50%)", zIndex: 500, fontSize: 18, color: C.white, textShadow: "0 1px 3px rgba(0,0,0,0.6)", pointerEvents: "none" }}>⬆</div>
          )}
          {viewMode === "diagram" ? (
            <HoleDiagramVector hole={holeForDisplay} bearing={bearing} distanceUnit={distanceUnit} anchorLat={anchorLat} anchorLon={anchorLon} selected={selectedHazard} onSelect={setSelectedHazard} />
          ) : (
            <RotatedSurveyMap points={boundsPoints} singlePointZoom={17} bearing={bearing} padding={24}>
              <TileLayer
                url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
                attribution="Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community"
                maxNativeZoom={19}
                maxZoom={22}
              />
              {/* 7 Nov — fairway outlines, shown alongside bunkers/hazards (no distance labels,
                 per the user's own request — a fairway shape is for orientation, not carry
                 distance). Drawn under the bunker/hazard polygons below (declared first in the
                 same overlay pane, so later siblings paint on top) and at low opacity so it reads
                 as a subtle ground-cover tint over the satellite imagery, not a solid block. */}
              {(hole.fairways || []).map((vertices, i) => (
                <Polygon key={`fairway-${i}`} positions={vertices.map((p) => [p.lat, p.lon])} pathOptions={{ color: "#7FA05E", weight: 1, fillColor: "#9DBE7E", fillOpacity: 0.2 }} />
              ))}
              {/* 14 Dec — tappable bunkers/hazards (see selectedHazard state above). This view is
                 read-only (no click-to-place behavior, unlike DriveMapModal), so no
                 stopPropagation is needed on these clicks. */}
              {(hole.bunkers || []).map((vertices, i) => (
                <Polygon
                  key={`bunker-${i}`}
                  positions={vertices.map((p) => [p.lat, p.lon])}
                  pathOptions={{
                    color: C.brass, weight: selectedHazard?.type === "bunker" && selectedHazard.index === i ? 3 : 1,
                    fillColor: C.brass, fillOpacity: 0.45,
                  }}
                  eventHandlers={{ click: () => setSelectedHazard((prev) => toggleHazardSelection(prev, "bunker", i)) }}
                />
              ))}
              {(hole.hazards || []).map((hz, i) => (
                <Polygon
                  key={`hazard-${i}`}
                  positions={hz.vertices.map((p) => [p.lat, p.lon])}
                  pathOptions={{
                    color: "#2f6f8f", weight: selectedHazard?.type === "hazard" && selectedHazard.index === i ? 3 : 1,
                    fillColor: "#2f6f8f", fillOpacity: 0.4,
                  }}
                  eventHandlers={{ click: () => setSelectedHazard((prev) => toggleHazardSelection(prev, "hazard", i)) }}
                />
              ))}
              {selectedDist && (
                <React.Fragment>
                  <Marker position={[selectedDist.front.lat, selectedDist.front.lon]} icon={distanceLabelIcon(`${Math.round(displayDistance(selectedDist.frontYards, distanceUnit))}${mapUnit}`)} />
                  <Marker position={[selectedDist.back.lat, selectedDist.back.lon]} icon={distanceLabelIcon(`${Math.round(displayDistance(selectedDist.backYards, distanceUnit))}${mapUnit}`)} />
                </React.Fragment>
              )}
              {hasGreenPolygon && <Polygon positions={hole.greenPolygon.map((p) => [p.lat, p.lon])} pathOptions={{ color: C.white, weight: 2, fillColor: C.turf, fillOpacity: 0.35 }} />}
              {hole.teeLat != null && <Marker position={[hole.teeLat, hole.teeLon]} icon={teeIcon} />}
              {hole.greenLat != null && <Marker position={[hole.greenLat, hole.greenLon]} icon={greenIcon} />}
            </RotatedSurveyMap>
          )}
        </div>
        {distanceToGreen != null && (
          <div style={{ fontFamily: mono, fontSize: 14, color: C.ink, marginTop: 10, flexShrink: 0 }}>
            Distance to green centre: <b>{Math.round(displayDistance(distanceToGreen, distanceUnit))} {unitLabel}</b>
          </div>
        )}
      </div>
    </div>
  );
}

/* standard relative-luminance approximation for a hex color — not full WCAG contrast math, but
   plenty accurate for a handful of fixed tee-preset colors. Shared by readableTextOn (text
   color) and PlayerTeeChips (glow treatment for light-colored chips), below. */
function colorLuminance(hex) {
  const clean = (hex || "#8A8A8A").replace("#", "");
  const r = parseInt(clean.substring(0, 2), 16) || 0;
  const g = parseInt(clean.substring(2, 4), 16) || 0;
  const b = parseInt(clean.substring(4, 6), 16) || 0;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}
/* picks readable text color (near-black or white) for a given hex background — used by the
   per-player tee chips (PlayerTeeChips, below) to keep each selected tee's colored chip legible
   regardless of how light/dark that tee's own color is (e.g. white/yellow chips need dark text,
   black/blue/red/green chips need light text). */
function readableTextOn(hex) {
  return colorLuminance(hex) > 0.6 ? "#1A1A1A" : "#FFFFFF";
}

/* Per-player tee selection at round setup — redesigned 14 Aug after the user liked the look and
   feel of the 13 Aug TeePickerModal popup above (colored rows, live Hcp → Allowance → Playing
   Hcp) but reported its entry point — a plain outlined button showing only the current tee —
   "does not really read as a clickable button." Per the user's explicit direction, the popup is
   gone: every one of the course's tees now renders directly as its own tappable color chip,
   side by side, right in the player's card — a segmented control where the choices themselves
   are the buttons, nothing hidden behind a tap. Selecting a chip is immediate (calls
   onSelectTee straight away and highlights that chip) — there's no separate confirm/cancel step
   the way the modal needed one, since nothing is hidden to discard. The Hcp → Allowance →
   Playing Hcp preview (same math as before) then slides open beneath the chips via a
   max-height/opacity transition, the same technique already used for the compact-ribbon nav
   collapse elsewhere in this file — it opens shortly after this row first mounts (i.e. once the
   player is toggled on), rather than popping in instantly. */
function PlayerTeeChips({ player, course, teeId, onSelectTee }) {
  const tees = getCourseTees(course);
  const [allowance, setAllowance] = useState("100");
  const selectedTee = tees.find((t) => t.id === teeId) || tees[0];
  const hi = player ? computeHandicapIndex((player.differentials || []).map((d) => d.value)) : null;
  const par = course ? parTotal(course) : 0;
  const ch = courseHandicap(hi, selectedTee?.slope, selectedTee?.rating, par);
  // an empty field (user cleared it while typing) defaults to 100%, not 0 — Number("") is 0,
  // which would otherwise flash "Playing Hcp: 0" mid-edit rather than just holding steady
  const allowancePct = allowance.trim() === "" ? 100 : Number(allowance);
  const playingHcp = !isNaN(allowancePct) ? Math.round(ch * (allowancePct / 100)) : ch;

  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setExpanded(true), 20);
    return () => clearTimeout(t);
  }, []);

  return (
    <div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {tees.map((t) => {
          const isSelected = t.id === selectedTee.id;
          const textColor = readableTextOn(t.color);
          // a light-colored tee's own fill (e.g. White, #FBF9F2) sits so close to the card's
          // own white background that a selected chip read as "inactive" (user's report, 14
          // Aug) — every other, more-saturated color already reads clearly selected via its own
          // full-color fill, so this only kicks in for light colors: an accent-colored glow
          // ring around the border, on top of the same fill/text treatment every color gets.
          const isLight = colorLuminance(t.color) > 0.6;
          return (
            <button
              key={t.id}
              onClick={() => onSelectTee(t.id)}
              style={{
                display: "flex", alignItems: "center", gap: 6, fontFamily: sans, cursor: "pointer",
                border: `1.5px solid ${isSelected ? (isLight ? C.fairway : t.color) : C.line}`, borderRadius: 6, padding: "6px 10px",
                background: isSelected ? t.color : C.white, color: isSelected ? textColor : C.ink,
                fontWeight: isSelected ? 700 : 500,
                boxShadow: isSelected
                  ? (isLight ? `0 0 0 3px ${C.fairway}4D, 0 0 8px 1px ${C.fairway}80, 0 1px 3px rgba(0,0,0,0.18)` : "0 1px 3px rgba(0,0,0,0.18)")
                  : "none",
                transition: "background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease",
              }}
            >
              {!isSelected && <span style={{ width: 9, height: 9, borderRadius: "50%", display: "inline-block", background: t.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />}
              <span style={{ fontSize: 12.5 }}>{t.name}</span>
            </button>
          );
        })}
      </div>
      <div style={{ overflow: "hidden", maxHeight: expanded ? 80 : 0, opacity: expanded ? 1 : 0, transition: "max-height 0.28s ease, opacity 0.22s ease" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, paddingTop: 8, borderTop: `1px solid ${C.line}` }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: sans, fontSize: 10, color: C.turf, marginBottom: 3 }}>Hcp</div>
            <div style={{ ...inputStyle, padding: "5px 6px", textAlign: "center", fontFamily: mono, fontWeight: 700, fontSize: 13 }}>{hi != null ? hi.toFixed(1) : "—"}</div>
          </div>
          <div style={{ fontSize: 14, color: C.turf, marginTop: 12 }}>→</div>
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: sans, fontSize: 10, color: C.turf, marginBottom: 3 }}>Allowance</div>
            <input
              style={{ ...inputStyle, padding: "5px 6px", textAlign: "center", fontFamily: mono, fontSize: 13 }}
              value={allowance}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setAllowance(e.target.value.replace(/[^0-9]/g, ""))}
              inputMode="numeric"
            />
          </div>
          <div style={{ fontSize: 14, color: C.turf, marginTop: 12 }}>→</div>
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: sans, fontSize: 10, color: C.turf, marginBottom: 3 }}>Playing Hcp</div>
            <div style={{ ...inputStyle, padding: "5px 6px", textAlign: "center", fontFamily: mono, fontWeight: 700, fontSize: 13, borderColor: C.fairway }}>{playingHcp}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* minimalist silhouette mic icon (capsule + stand + base) — replaces the old 🎙️ emoji glyph,
   which also sidesteps the emoji-glyph-height cross-device inconsistency documented on
   headerActionBtnStyle's old comment, since an SVG renders at an exact, consistent size. */
function MicIcon({ size = 18, color }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }}>
      <rect x="9" y="2" width="6" height="12" rx="3" fill={color} />
      <path d="M5 11a7 7 0 0 0 14 0" stroke={color} strokeWidth="2" strokeLinecap="round" fill="none" />
      <line x1="12" y1="18" x2="12" y2="21.5" stroke={color} strokeWidth="2" strokeLinecap="round" />
      <line x1="8" y1="21.5" x2="16" y2="21.5" stroke={color} strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/* redesigned 13 Aug, at the user's request: a minimalist mic silhouette with the configured
   caddy wake-word name shown below it, rather than emoji + "Voice caddy"/"Listening…" text —
   and sized to match the wind panel's height exactly (both are stretched to the same row
   height by the flex row that renders them side by side — see the `alignItems: "stretch"`
   wrapper in PlayTab — with `flex: 1` on the button itself to actually fill that stretched
   space).
   Two "trouble" states share one badge/popup treatment, also added 13 Aug at the user's
   request: recognizer errors (voiceError — mic blocked, Brave's broken backend, etc.) and
   heard-the-wake-word-but-didn't-match transcripts (voiceUnmatched). Rather than always-visible
   inline text (which competed for the same small footprint as the wind panel), the button
   greys out (CSS grayscale + reduced opacity) with a small yellow/black warning badge, and
   tapping it while either is set opens a popup with the actual message instead of toggling
   voice caddy on/off — worded and actioned differently per case (error: "Turn off voice
   caddy"/"Dismiss", since the badge reflects an ongoing problem that isn't going away on its
   own; unmatched: "Try again"/"Dismiss", since it's a one-off transient notice and both actions
   clear it — "Try again" additionally speaks a short reminder of the wake-word phrasing, since
   the golfer may not be looking at the screen). The two are mutually exclusive in practice —
   handleVoiceCommand clears whichever isn't relevant before setting the other — so `trouble`
   below is just whichever one is currently non-empty. The badge lives in an unfiltered sibling
   wrapper (not inside the grayscale'd button) so it stays full-color. */
function VoiceCaddyButton({ voiceOn, setVoiceOn, voiceMsg, voiceError, voiceUnmatched, setVoiceUnmatched, mePlayer, wakeWord }) {
  const supported = voiceSupported();
  const name = (wakeWord || "").trim() || "Gaddy";
  const [showTroublePopup, setShowTroublePopup] = useState(false);
  const trouble = voiceError || voiceUnmatched;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }}>
      <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, width: "100%" }}>
        <button
          title={
            voiceError ? "Voice caddy trouble — tap for details"
            : voiceUnmatched ? "Didn't catch that — tap for details"
            : !supported ? "Voice control needs a browser with speech recognition (Chrome works best)"
            : !mePlayer ? "Mark a player as ⭐ you in the Players tab first"
            : voiceOn ? `Listening for "Hey ${name}, I'm using a..." or "Hey ${name}, record shot"`
            : "Turn on voice caddy"
          }
          disabled={!supported}
          onClick={() => { if (trouble) setShowTroublePopup(true); else setVoiceOn(!voiceOn); }}
          style={{
            display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 3,
            flex: 1, minWidth: 58, border: `1px solid ${voiceOn ? C.flag : C.line}`, borderRadius: 8,
            background: voiceOn ? C.flag : C.white, padding: "0 10px", boxSizing: "border-box",
            opacity: supported ? 1 : 0.5, cursor: supported ? "pointer" : "not-allowed",
            filter: trouble ? "grayscale(1)" : "none",
          }}
        >
          <MicIcon size={18} color={voiceOn ? C.white : C.fairway} />
          <span style={{ fontFamily: sans, fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: voiceOn ? C.white : C.turf, whiteSpace: "nowrap" }}>
            {name}
          </span>
        </button>
        {trouble && (
          <div
            aria-hidden="true"
            style={{
              position: "absolute", top: -6, right: -6, width: 17, height: 17, borderRadius: "50%",
              background: "#F2C230", color: "#1A1A14", border: "1.5px solid " + C.white,
              fontFamily: sans, fontSize: 11, fontWeight: 900, lineHeight: "1",
              display: "flex", alignItems: "center", justifyContent: "center",
              boxShadow: "0 1px 3px rgba(0,0,0,0.35)", pointerEvents: "none",
            }}
          >
            !
          </div>
        )}
      </div>
      {voiceOn && voiceMsg && !trouble && <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, maxWidth: 150, textAlign: "center", marginTop: 3 }}>{voiceMsg}</div>}
      {showTroublePopup && trouble && (
        <div
          onClick={() => setShowTroublePopup(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ background: C.paper, borderRadius: 10, padding: 18, width: "100%", maxWidth: 340, boxSizing: "border-box" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
              <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#F2C230", color: "#1A1A14", fontFamily: sans, fontSize: 13, fontWeight: 900, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>!</div>
              <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway }}>{voiceError ? "Voice caddy trouble" : "Didn't catch that"}</div>
            </div>
            <div style={{ fontFamily: sans, fontSize: 13, color: C.ink, lineHeight: 1.5, marginBottom: 16 }}>{trouble}</div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              {voiceError ? (
                <>
                  <button style={btnGhost} onClick={() => { setVoiceOn(false); setShowTroublePopup(false); }}>Turn off voice caddy</button>
                  <button style={btnPrimary} onClick={() => setShowTroublePopup(false)}>Dismiss</button>
                </>
              ) : (
                <>
                  <button style={btnGhost} onClick={() => { setVoiceUnmatched(""); setShowTroublePopup(false); }}>Dismiss</button>
                  <button
                    style={btnPrimary}
                    onClick={() => {
                      speak(`Try again — say "Hey ${name}" plus a club name, or "Hey ${name}, record shot."`);
                      setVoiceUnmatched("");
                      setShowTroublePopup(false);
                    }}
                  >
                    Try again
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* Small pulsing "!" badge offered when the auto shot-stop detector thinks you've walked to your
   ball and stopped (see shotDetectorStep above) — sits on the corner of whichever button
   ("Mark drive"/"Mark shot") would record that exact shot, as a one-tap alternative to hunting
   for it, without blocking the view of the screen. Replaced an earlier floating banner (25 Sep,
   per explicit user feedback: "hindering when you are just simply viewing the app or standing
   prepping for your next shot") that sat fixed over the bottom of the screen at all times while
   a shot was pending. The badge needs no dismiss action of its own — it disappears the moment
   the shot is actually marked (myPending's anchor changes, which resets the detector for the
   new anchor) or the golfer moves again. Purely decorative/pointer-events:none — the existing
   Mark button underneath it is still what actually gets tapped, and already pre-fills from the
   live GPS position (see markDriveForStroke/markNextShotForStroke/markDriveForBB/
   markNextShotForBB), which is effectively the same spot the detector just stopped at. */
function ShotAlertBadge() {
  return (
    <span
      aria-hidden="true"
      style={{
        position: "absolute", top: -7, right: -7, width: 18, height: 18, borderRadius: "50%",
        background: C.flag, color: C.white, fontFamily: sans, fontWeight: 800, fontSize: 12,
        display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1,
        boxShadow: `0 0 0 2px ${C.white}`, animation: "shotAlertPulse 1.4s ease-in-out infinite",
        pointerEvents: "none", zIndex: 2,
      }}
    >
      !
    </span>
  );
}

function Tab({ label, active, onClick }) {
  return (
    <button
      onClick={onClick}
      style={{
        flex: 1, minWidth: 0, fontFamily: serif, fontSize: 13, letterSpacing: "0.02em", textTransform: "uppercase",
        padding: "11px 4px", background: "transparent", border: "none", cursor: "pointer",
        whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
        color: active ? C.white : "rgba(251,249,242,0.55)",
        borderBottom: active ? `2px solid ${C.brass}` : "2px solid transparent",
      }}
    >
      {label}
    </button>
  );
}

/* dropdown shown from the ribbon's hamburger button while a round is being actively scored
   (compact header mode — see App()). Holds the same Play/Courses/Players/History navigation
   the full-width tab row normally shows, plus — separated by a divider, its own slot — a
   "Back to setup" action wired to the in-progress round's abandonRound(). A transparent
   full-viewport backdrop behind the panel closes it on an outside tap. */
function NavMenu({ tab, setTab, onClose, activeRound }) {
  const items = [
    { key: "play", label: "Play" },
    { key: "courses", label: "Courses" },
    { key: "players", label: "Players" },
    { key: "history", label: "History" },
  ];
  return (
    <>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 40, background: "transparent" }} />
      <div
        style={{
          position: "absolute", top: "100%", left: 14, right: 14, zIndex: 50, marginTop: 6,
          background: C.white, border: `1px solid ${C.line}`, borderRadius: 8,
          boxShadow: "0 8px 24px rgba(0,0,0,0.3)", overflow: "hidden",
        }}
      >
        {items.map((it) => (
          <button
            key={it.key}
            onClick={() => { setTab(it.key); onClose(); }}
            style={{
              display: "block", width: "100%", textAlign: "left", padding: "12px 16px",
              background: tab === it.key ? C.paper2 : "transparent", border: "none",
              borderBottom: `1px solid ${C.line}`, fontFamily: serif, fontSize: 14,
              textTransform: "uppercase", letterSpacing: "0.02em", cursor: "pointer",
              color: tab === it.key ? C.fairway : C.ink,
            }}
          >
            {it.label}
          </button>
        ))}
        {activeRound && (
          <button
            onClick={() => { activeRound.onBack(); onClose(); }}
            style={{
              display: "block", width: "100%", textAlign: "left", padding: "12px 16px",
              background: "transparent", border: "none", borderTop: `2px solid ${C.line}`,
              fontFamily: sans, fontSize: 13, fontWeight: 600, color: C.flag, cursor: "pointer",
            }}
          >
            ← Back to setup
          </button>
        )}
      </div>
    </>
  );
}

function Field({ label, children }) {
  return (
    <label style={{ display: "block", marginBottom: 12 }}>
      {/* fixed 2-line height regardless of actual label length — otherwise a short label like
          "Holes" sits on one line while a neighboring label like "Rating (optional)" wraps to
          two in a narrow grid column, and their inputs end up starting at different heights */}
      <div style={{ fontSize: 12, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginBottom: 5, fontFamily: sans, lineHeight: "14px", minHeight: 28, display: "flex", alignItems: "flex-end" }}>
        {label}
      </div>
      {children}
    </label>
  );
}
const inputStyle = {
  width: "100%", padding: "11px 12px", border: `1px solid ${C.line}`, borderRadius: 5,
  background: C.white, fontFamily: sans, fontSize: 16, color: C.ink, boxSizing: "border-box",
};
/* <select> elements render with their own native height/padding on many mobile browsers
   even with identical CSS to a text input — this normalizes them so dropdowns line up
   with neighboring text fields instead of looking shorter/misaligned */
const selectStyle = {
  ...inputStyle,
  appearance: "none", WebkitAppearance: "none", MozAppearance: "none",
  // No explicit height/line-height here on purpose — with native appearance stripped and the
  // same padding/border/font-size/box-sizing as inputStyle, the box model alone produces the
  // same height as a sibling text input. An earlier fixed height (44px) was a rounding guess
  // that ended up 2-3px taller than the real computed input height on the user's device.
  backgroundImage: "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'><path d='M0 0l5 6 5-6z' fill='%234b5d4a'/></svg>\")",
  backgroundRepeat: "no-repeat", backgroundPosition: "right 12px center", paddingRight: 30,
};
const btnPrimary = {
  background: C.fairway, color: C.white, border: "none", borderRadius: 6, padding: "17px 20px",
  fontFamily: sans, fontSize: 17, fontWeight: 600, cursor: "pointer",
};
const btnGhost = {
  background: "transparent", color: C.fairway, border: `1px solid ${C.fairway}`, borderRadius: 6,
  padding: "10px 16px", fontFamily: sans, fontSize: 14, fontWeight: 600, cursor: "pointer",
};
/* the top green ribbon's menu toggle — only rendered while a round is actively being scored
   (see App()'s `compact` state), replacing the full Play/Courses/Players/History tab row to
   free up vertical space on the scoring screen. Sized/faded via inline transition so it visibly
   "grows in" as the tab row collapses, rather than just popping in. */
const hamburgerBtnStyle = {
  height: 34, borderRadius: 6, border: "1px solid rgba(251,249,242,0.35)",
  background: "rgba(251,249,242,0.12)", color: C.white, fontSize: 16, cursor: "pointer",
  display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, padding: 0,
};
const btnDanger = {
  background: "transparent", color: C.flag, border: `1px solid ${C.flag}`, borderRadius: 6,
  padding: "8px 12px", fontFamily: sans, fontSize: 13, fontWeight: 600, cursor: "pointer",
};
const thStyle = { textAlign: "left", padding: "9px 12px", borderBottom: `1px solid ${C.line}`, fontSize: 12, textTransform: "uppercase", color: C.turf };
const tdStyle = { padding: "9px 12px", borderBottom: `1px solid ${C.line}`, fontSize: 14 };
const cardStyle = { background: C.white, border: `1px solid ${C.line}`, borderRadius: 8, padding: "16px 18px" };

/* compact table cell styles for the manual hole-entry grid specifically — that table has 5
   columns of mostly short values (numbers, a two-letter unit) packed into a narrow phone
   width, so it gets much tighter padding than the general-purpose thStyle/tdStyle above */
const holeThStyle = { textAlign: "center", padding: "6px 3px", borderBottom: `1px solid ${C.line}`, fontSize: 11, textTransform: "uppercase", color: C.turf };
const holeTdStyle = { padding: "5px 3px", borderBottom: `1px solid ${C.line}`, fontSize: 13, textAlign: "center" };
/* select with the browser's native appearance stripped so the chosen value is actually visible
   next to a small custom arrow, instead of the native control hiding the value behind its own
   arrow when squeezed into a narrow table cell (what was happening with the Par dropdown) */
const holeSelectStyle = {
  ...inputStyle, padding: "4px 16px 4px 2px", fontSize: 13, textAlign: "center", textAlignLast: "center",
  appearance: "none", WebkitAppearance: "none", MozAppearance: "none",
  backgroundImage: "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 10 6'><path d='M0 0l5 6 5-6z' fill='%234b5d4a'/></svg>\")",
  backgroundRepeat: "no-repeat", backgroundPosition: "right 2px center",
};
const emptyStyle = { fontFamily: sans, fontSize: 15, color: C.turf, padding: "24px 0", textAlign: "center" };

/* ================= COURSES TAB ================= */
function CoursesTab({ courses, setCourses, location, requestLocation, distanceUnit }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [numHoles, setNumHoles] = useState(18);
  const [rating, setRating] = useState("");
  const [slope, setSlope] = useState("");
  /* tee-box colors (13 Aug feature, extended same day once OSM tee-box detection was added) —
     the holes table above always describes the "primary" tee (teeColor, defaulting to White);
     additional tee boxes are optional, entered manually (par/color/rating/slope/per-hole
     yardage, no GPS — see addExtraTee) OR auto-populated from OpenStreetMap's own colour-tagged
     `golf=tee` markers when a course has them (see applyOSMTeeSets below), in which case they
     DO carry real per-tee GPS via each extra tee's `teeLatLon` map (`fromOSM: true` marks
     these). A manually-added extra tee has no `teeLatLon`, so getTeeHole() falls back to the
     primary tee's shared location for it, same as before. */
  const [teeColor, setTeeColor] = useState("White");
  const [extraTees, setExtraTees] = useState([]);
  /* whether the CURRENT primary tee's yardage/GPS numbers came from a matched OSM tee set (see
     applyOSMHoles) — carried along so that if the primary is later swapped out via
     handleTeeColorChange, the demoted tee's "📍 OSM" badge (see extraTees.map render) stays
     accurate instead of always reading as manually-entered. */
  const [primaryFromOSM, setPrimaryFromOSM] = useState(false);
  /* which club GolfCourseAPI's rating/slope auto-fill (19 Aug) actually matched, if any — shown
     as a small caption under the Rating/Slope fields so it's clear where those numbers came from
     and that they're worth a glance before saving, without adding a whole status panel the way
     the OSM section has. Null whenever nothing was auto-filled (no match, lookup failed, key not
     configured) — those numbers just stay exactly as manually-editable as before this existed. */
  const [ratingSource, setRatingSource] = useState(null);
  const [manualLat, setManualLat] = useState("");
  const [manualLon, setManualLon] = useState("");
  const [holes, setHoles] = useState(
    Array.from({ length: 18 }, (_, i) => ({ number: i + 1, par: 4, yardage: "", strokeIndex: "", teeLat: null, teeLon: null, greenLat: null, greenLon: null, greenPolygon: null, bunkers: null, hazards: null, fairways: null }))
  );
  const [osmQuery, setOsmQuery] = useState("");
  const [osmResults, setOsmResults] = useState([]);
  const [osmLoading, setOsmLoading] = useState(false);
  const [osmStatus, setOsmStatus] = useState("");
  const [osmFailed, setOsmFailed] = useState(false);
  const [lastOSMCandidate, setLastOSMCandidate] = useState(null);
  const [osmCache, setOsmCache] = useState(() => loadOSMCache());
  const [osmFromCache, setOsmFromCache] = useState(false);
  const [showManualHelpers, setShowManualHelpers] = useState(false);
  const [nearbyLoading, setNearbyLoading] = useState(false);

  function cacheOSMHoles(key, holes, teeSets) {
    const entry = { holes, teeSets: teeSets || [], cachedAt: Date.now() };
    const next = { ...osmCache, [key]: entry };
    setOsmCache(next);
    saveOSMCache(next);
  }

  const sorted = useMemo(() => {
    if (!location) return courses;
    return [...courses].sort((a, b) => {
      const da = a.lat != null ? haversine(location.lat, location.lon, a.lat, a.lon) : Infinity;
      const db = b.lat != null ? haversine(location.lat, location.lon, b.lat, b.lon) : Infinity;
      return da - db;
    });
  }, [courses, location]);

  async function searchOSM() {
    const q = osmQuery.trim() || name.trim();
    if (!q) return;
    setOsmLoading(true); setOsmStatus(""); setOsmResults([]); setOsmFailed(false);
    try {
      const results = await searchOSMCourses(q);
      setOsmResults(results);
      if (results.length === 0) setOsmStatus("No matches on OpenStreetMap — try adding a city, or set the pin manually below.");
    } catch (e) {
      setOsmStatus("Couldn't reach OpenStreetMap right now — set the pin manually below.");
    }
    setOsmLoading(false);
  }

  const NEARBY_RADIUS_METERS = 40000; // ~25 miles

  async function findNearby() {
    let loc = location;
    if (!loc) {
      loc = await requestLocation();
      if (!loc) {
        setOsmStatus("Couldn't get your location — check location permissions and try again, or search by name instead.");
        return;
      }
    }
    setNearbyLoading(true); setOsmStatus(""); setOsmResults([]); setOsmFailed(false);
    try {
      // offline-imported data first (3 Nov) — see fetchNearbyCoursesFromDB. An empty result here
      // just means "nothing imported near here yet" (the imported region starts with South
      // Africa), which falls straight through to the exact same live Overpass search as before;
      // a DB network failure degrades the same way rather than failing the whole lookup.
      let results = [];
      try {
        results = await fetchNearbyCoursesFromDB(loc.lat, loc.lon, NEARBY_RADIUS_METERS);
      } catch (e) {
        results = [];
      }
      if (results.length === 0) {
        results = await searchOSMNearby(loc.lat, loc.lon, NEARBY_RADIUS_METERS);
      }
      setOsmResults(results);
      if (results.length === 0) {
        setOsmStatus("No golf courses found on OpenStreetMap within 25 miles of you — try searching by name instead.");
      }
    } catch (e) {
      setOsmStatus("Couldn't reach OpenStreetMap right now — try again in a moment, or search by name.");
    }
    setNearbyLoading(false);
  }

  async function pickOSMResult(candidate) {
    setOsmLoading(true);
    setOsmFailed(false);
    setName(candidate.name);
    setManualLat(String(candidate.lat));
    setManualLon(String(candidate.lon));
    setOsmResults([]);
    setLastOSMCandidate(candidate);

    // rating/slope (19 Aug) — kicked off here, in parallel with the OSM hole lookup below, since
    // picking a course is the one moment we have a real course name to search GolfCourseAPI
    // with. Not awaited yet, so it runs concurrently rather than adding to the wait; applied
    // once both it and the OSM lookup have settled (see applyCourseRating calls below), since
    // the extra-tee color matching it does needs applyOSMHoles' extraTees already in place.
    const ratingPromise = lookupCourseRating(candidate.name);

    const key = osmCacheKey(candidate);
    const cached = osmCache[key];
    if (cached) {
      // older cache entries (saved before the 13 Aug tee-box detection round) have no
      // `teeSets` field at all — applyOSMHoles treats that the same as "none found", so a
      // course cached before this feature simply won't show tee colors until a Refresh
      applyOSMHoles(cached.holes, cached.teeSets, cached.cachedAt);
      applyCourseRating(await ratingPromise);
      setOsmLoading(false);
      return;
    }

    // offline-imported data first (3 Nov) — see fetchCourseGeometryFromDB. Tried before the live
    // Overpass path since it's our own server (no mirrors, no rate limit); a null result just
    // means this course isn't in the imported dataset yet (not an error), and a DB failure
    // degrades the exact same way — either way, falls straight through to the live path below.
    try {
      const dbResult = await fetchCourseGeometryFromDB(candidate);
      if (dbResult) {
        cacheOSMHoles(key, dbResult.holes, dbResult.teeSets);
        applyOSMHoles(dbResult.holes, dbResult.teeSets, null);
        applyCourseRating(await ratingPromise);
        setOsmLoading(false);
        return;
      }
    } catch (e) {
      // offline DB unreachable — fall through to live OSM below, same as a "not in the dataset" result
    }

    try {
      const { holes: osmHoles, teeSets } = await fetchOSMHoles(candidate);
      cacheOSMHoles(key, osmHoles, teeSets); // cache successes AND genuine zero-result answers — never cache a failure
      applyOSMHoles(osmHoles, teeSets, null);
    } catch (e) {
      // fetchOSMHoles throws only when every Overpass mirror failed (timeout/rate-limit/network) —
      // that's a temporary service problem, not "this course has no holes", so say so and offer a retry
      setOsmFailed(true);
      setOsmStatus("Location set, but OpenStreetMap's hole-data service (Overpass) is currently rejecting requests — it's a known, widespread issue with the free public service, not specific to this device or how the app is hosted. Try the retry button below in a minute (it tries 3 different mirrors), or enter holes manually.");
    }
    applyCourseRating(await ratingPromise);
    setOsmLoading(false);
  }

  /* builds course.tees-shaped extra-tee entries (see saveCourse) from OSM-detected tee sets —
     everything EXCEPT whichever detected color matches the current primary teeColor (that one
     instead upgrades the primary holes table in-place, see applyOSMHoles below), so a course's
     "White"/primary tee never shows up twice. */
  function applyOSMTeeSets(teeSets, primaryColorKey) {
    const others = (teeSets || []).filter((s) => s.colorKey !== primaryColorKey);
    setExtraTees(others.map((s) => ({
      id: uid(), name: s.name, color: s.color, rating: "", slope: "",
      yardages: Object.fromEntries(Object.entries(s.holes).map(([num, h]) => [num, h.yardage ? String(h.yardage) : ""])),
      teeLatLon: Object.fromEntries(Object.entries(s.holes).map(([num, h]) => [num, { lat: h.teeLat, lon: h.teeLon }])),
      fromOSM: true,
    })));
  }

  function applyOSMHoles(osmHoles, teeSets, cachedAt) {
    setOsmFromCache(cachedAt != null);
    const cacheNote = cachedAt != null ? ` (loaded from local cache, last checked ${new Date(cachedAt).toLocaleDateString()} — tap Refresh below to re-check OpenStreetMap)` : "";
    if (osmHoles.length > 0) {
      const n = osmHoles.length <= 9 ? 9 : 18;
      const total = Math.max(n, osmHoles.length);
      const newHoles = Array.from({ length: total }, (_, i) => {
        const num = i + 1;
        const found = osmHoles.find((h) => h.number === num);
        return {
          number: num,
          par: found?.par || 4,
          yardage: found?.yardageMeters ? Math.round(found.yardageMeters / 0.9144) : "",
          strokeIndex: found?.strokeIndex || "",
          teeLat: found?.teeLat ?? null,
          teeLon: found?.teeLon ?? null,
          greenLat: found?.greenLat ?? null,
          greenLon: found?.greenLon ?? null,
          // real green polygon (14 Aug back-edge round), when OpenStreetMap has one mapped for
          // this hole — carried through to saveCourse below so live in-round distances can
          // recompute "back of the green" from the player's own position (see greenAimPoint)
          greenPolygon: found?.greenPolygon ?? null,
          // bunker/hazard polygons (3 Nov), same "carry through to saveCourse" treatment —
          // an array of polygons for bunkers (several possible per hole) and an array of
          // {kind, vertices} for water/lateral-water hazards; null for either when OSM has
          // nothing mapped for this hole, which is the common case.
          bunkers: found?.bunkers ?? null,
          hazards: found?.hazards ?? null,
          // fairway polygon(s) (5 Nov, vector-diagram round) — same carry-through treatment,
          // array of vertex arrays since a dogleg can be mapped as more than one way; null when
          // OSM has nothing mapped (the common case — sparser coverage than bunkers/hazards).
          fairways: found?.fairways ?? null,
        };
      });
      const gpsCount = osmHoles.filter((h) => h.greenLat != null).length;

      // if OSM's own colour-tagged tee markers (see api/osm-holes.js / buildOSMTeeSets) include
      // a set matching the CURRENT primary tee color (teeColor, default "White"), use its real
      // per-tee GPS/yardage to upgrade the primary table's numbers in place — strictly more
      // accurate than the golf=hole-way-vertex fallback above, and it's the same tee either way
      // so this doesn't change what "the primary tee" means, just how precisely it's measured.
      const primaryKey = teeColor.trim().toLowerCase();
      const primarySet = (teeSets || []).find((s) => s.colorKey === primaryKey);
      if (primarySet) {
        newHoles.forEach((h) => {
          const override = primarySet.holes[h.number];
          if (override) {
            if (override.yardage != null) h.yardage = override.yardage;
            h.teeLat = override.teeLat;
            h.teeLon = override.teeLon;
          }
        });
      }
      setPrimaryFromOSM(!!primarySet);
      applyOSMTeeSets(teeSets, primaryKey);

      // most real-world OpenStreetMap golf mapping only draws tee-box shapes without ever
      // filling in the `tee=<colour>`/`ref=<hole>` tags this detection needs (confirmed by
      // checking several real, well-mapped courses live — bare `golf=tee` with no colour/ref
      // is the common case, not an edge case) — so finding 0 colors here is normal and expected
      // for most courses, not a sign anything is broken. Said explicitly so it doesn't read as
      // silent failure the way it did before this note existed.
      const teeNote = (teeSets || []).length
        ? ` — detected ${teeSets.length} tee color${teeSets.length !== 1 ? "s" : ""} on OpenStreetMap (${teeSets.map((s) => s.name).join(", ")})${
            primarySet ? "" : `; none matched the "${teeColor}" primary tee above, so the par/distance table still uses the course's general hole line — the detected colors are all listed as extra tees below`
          }; see the Tee boxes section below`
        : " — no colour-coded tee boxes found on OpenStreetMap for this course (most courses aren't mapped to that level of detail); if you know the different tee distances, add them below with \"+ Add another tee box\"";

      setNumHoles(total);
      setHoles(newHoles);
      setOsmStatus(`Found ${osmHoles.length} hole${osmHoles.length !== 1 ? "s" : ""} mapped on OpenStreetMap (${gpsCount} with tee/green GPS for live distance)${cacheNote}${teeNote} — review par/distance below before saving.`);
    } else {
      setExtraTees([]);
      setPrimaryFromOSM(false);
      setOsmStatus(`Location set from OpenStreetMap, but no hole-by-hole data is mapped for this course yet${cacheNote} — enter holes manually below.`);
    }
  }

  /* rating/slope auto-fill (19 Aug) — applies a GolfCourseAPI match (see lookupCourseRating,
     fired from pickOSMResult) to the primary Rating/Slope fields, and best-effort backfills any
     existing extra tee whose color it can also match. `course` is null on no-match/failure/
     not-yet-configured, in which case this is a no-op — the fields stay exactly as
     manually-editable as they've always been. Runs after applyOSMHoles so extraTees already
     reflects whatever OSM detected. */
  function applyCourseRating(course) {
    if (!course || !course.tees) return;
    const teeList = (course.tees.male && course.tees.male.length ? course.tees.male : course.tees.female) || [];
    if (!teeList.length) return;
    const primaryKey = teeColor.trim().toLowerCase();
    const primaryMatch = teeList.find((t) => matchTeePreset(t.tee_name)?.name.toLowerCase() === primaryKey) || teeList[0];
    if (primaryMatch.course_rating != null) setRating(String(primaryMatch.course_rating));
    if (primaryMatch.slope_rating != null) setSlope(String(primaryMatch.slope_rating));
    setExtraTees((prev) => prev.map((t) => {
      if (t.rating) return t; // don't clobber anything already filled in
      const m = teeList.find((apiTee) => matchTeePreset(apiTee.tee_name)?.name === t.name);
      if (!m) return t;
      return { ...t, rating: m.course_rating != null ? String(m.course_rating) : t.rating, slope: m.slope_rating != null ? String(m.slope_rating) : t.slope };
    }));
    setRatingSource(course.club_name || course.course_name || "GolfCourseAPI");
  }

  /* fires when the "par/distance table above is from the ___ tees" dropdown changes. Simply
     relabeling teeColor (the old behavior) left the table showing stale numbers from whatever
     tee was primary at OSM-fetch time — reported by the user as "the yardages don't change when
     I select a tee box color, so I have no way of knowing if it finds the different color tee
     boxes." Fix: if the newly-picked color already has data sitting in extraTees (whether
     OSM-detected or manually entered), swap it into the primary table/rating/slope right now,
     and demote the outgoing primary's data into its place in extraTees — so no data is ever
     lost, and the table always reflects whichever tee is currently selected as primary. If the
     newly-picked color has no known data yet, this is just the plain manual-entry case (e.g.
     switching the label before ever filling anything in) — behaves exactly as before: relabel
     only, nothing to swap. */
  function handleTeeColorChange(newColor) {
    if (newColor === teeColor) return;
    const match = extraTees.find((t) => t.name === newColor);
    if (!match) { setTeeColor(newColor); return; }
    const oldPreset = TEE_PRESETS.find((p) => p.name === teeColor);
    const demoted = {
      id: uid(),
      name: teeColor,
      color: oldPreset?.color || C.turf,
      rating, slope,
      yardages: Object.fromEntries(holes.map((h) => [h.number, h.yardage !== "" && h.yardage != null ? String(h.yardage) : ""])),
      teeLatLon: Object.fromEntries(holes.map((h) => [h.number, { lat: h.teeLat, lon: h.teeLon }])),
      fromOSM: primaryFromOSM,
    };
    setHoles(holes.map((h) => {
      const y = match.yardages[h.number];
      const gps = match.teeLatLon?.[h.number];
      return {
        ...h,
        yardage: y !== undefined && y !== "" ? Number(y) : h.yardage,
        teeLat: gps ? gps.lat : h.teeLat,
        teeLon: gps ? gps.lon : h.teeLon,
      };
    }));
    setRating(match.rating || "");
    setSlope(match.slope || "");
    setPrimaryFromOSM(!!match.fromOSM);
    setExtraTees([...extraTees.filter((t) => t.id !== match.id), demoted]);
    setTeeColor(newColor);
  }

  /* always bypasses the cache — used both to retry after a failure and to force-refresh a
     cached answer (e.g. OpenStreetMap volunteers may have added hole data since it was cached) */
  async function refreshOSMHoles() {
    if (!lastOSMCandidate) return;
    setOsmLoading(true);
    setOsmFailed(false);
    setOsmFromCache(false);
    setOsmStatus("Checking OpenStreetMap…");
    try {
      const { holes: osmHoles, teeSets } = await fetchOSMHoles(lastOSMCandidate);
      cacheOSMHoles(osmCacheKey(lastOSMCandidate), osmHoles, teeSets);
      applyOSMHoles(osmHoles, teeSets, null);
    } catch (e) {
      setOsmFailed(true);
      setOsmStatus("Still rejecting requests across all 3 mirrors — the public Overpass service is under heavy load right now (a known, current issue, unrelated to this app). The course location is saved either way; enter holes manually below, or try again in a few minutes.");
    }
    setOsmLoading(false);
  }

  function resetForm() {
    setName(""); setNumHoles(18); setRating(""); setSlope(""); setManualLat(""); setManualLon("");
    setHoles(Array.from({ length: 18 }, (_, i) => ({ number: i + 1, par: 4, yardage: "", strokeIndex: "", teeLat: null, teeLon: null, greenLat: null, greenLon: null, greenPolygon: null, bunkers: null, hazards: null, fairways: null })));
    setOsmQuery(""); setOsmResults([]); setOsmStatus(""); setOsmFailed(false); setLastOSMCandidate(null); setOsmFromCache(false);
    setTeeColor("White"); setExtraTees([]); setPrimaryFromOSM(false);
    setRatingSource(null);
    setAdding(false);
  }
  function updateHoleCount(n) {
    setNumHoles(n);
    setHoles(Array.from({ length: n }, (_, i) => holes[i] || { number: i + 1, par: 4, yardage: "", strokeIndex: "", teeLat: null, teeLon: null, greenLat: null, greenLon: null, greenPolygon: null, bunkers: null, hazards: null, fairways: null }));
  }
  function updateHole(i, field, val) {
    const next = [...holes];
    next[i] = { ...next[i], [field]: val };
    setHoles(next);
  }
  function nextUnusedPreset() {
    const used = new Set([teeColor, ...extraTees.map((t) => t.name)]);
    return TEE_PRESETS.find((p) => !used.has(p.name)) || TEE_PRESETS[0];
  }
  function addExtraTee() {
    const preset = nextUnusedPreset();
    setExtraTees([...extraTees, { id: uid(), name: preset.name, color: preset.color, rating: "", slope: "", yardages: {} }]);
  }
  function updateExtraTee(i, field, val) {
    const next = [...extraTees];
    if (field === "name") {
      const preset = TEE_PRESETS.find((p) => p.name === val);
      next[i] = { ...next[i], name: val, color: preset?.color || next[i].color };
    } else {
      next[i] = { ...next[i], [field]: val };
    }
    setExtraTees(next);
  }
  function updateExtraTeeYardage(i, holeNumber, val) {
    const next = [...extraTees];
    next[i] = { ...next[i], yardages: { ...next[i].yardages, [holeNumber]: val } };
    setExtraTees(next);
  }
  function removeExtraTee(i) {
    setExtraTees(extraTees.filter((_, idx) => idx !== i));
  }
  function autoFillStrokeIndex() {
    const next = holes.map((h, i) => ({ ...h, strokeIndex: (i % 18) + 1 }));
    setHoles(next);
  }
  async function useMyLocation() {
    const loc = await requestLocation();
    if (loc) { setManualLat(String(loc.lat)); setManualLon(String(loc.lon)); }
  }
  function openInMaps() {
    const q = encodeURIComponent(name.trim() || "golf course");
    window.open(`https://www.google.com/maps/search/?api=1&query=${q}`, "_blank", "noopener,noreferrer");
  }
  function saveCourse() {
    if (!name.trim()) return;
    const primaryPreset = TEE_PRESETS.find((p) => p.name === teeColor);
    const primaryTeeHoles = {};
    holes.forEach((h) => {
      primaryTeeHoles[h.number] = { yardage: h.yardage ? Number(h.yardage) : null, teeLat: h.teeLat ?? null, teeLon: h.teeLon ?? null };
    });
    const tees = [
      {
        id: uid(), name: teeColor, color: primaryPreset?.color || C.turf,
        rating: rating ? Number(rating) : null, slope: slope ? Number(slope) : null,
        holes: primaryTeeHoles,
      },
      ...extraTees.map((t) => {
        const teeHoles = {};
        holes.forEach((h) => {
          const yd = t.yardages[h.number];
          // manually-added extra tees (no `teeLatLon` — see addExtraTee) don't collect their
          // own GPS pin, so teeLat/teeLon stays unset and getTeeHole() falls back to the
          // primary tee's location for them; OSM-detected extra tees (fromOSM: true, populated
          // by applyOSMTeeSets) carry a real per-hole GPS point in `teeLatLon`, used here as-is
          const gps = t.teeLatLon?.[h.number];
          teeHoles[h.number] = { yardage: yd ? Number(yd) : null, teeLat: gps?.lat ?? null, teeLon: gps?.lon ?? null };
        });
        return {
          id: t.id, name: t.name, color: t.color,
          rating: t.rating ? Number(t.rating) : null, slope: t.slope ? Number(t.slope) : null,
          holes: teeHoles,
        };
      }),
    ];
    const course = {
      id: uid(), name: name.trim(),
      lat: manualLat !== "" ? Number(manualLat) : null,
      lon: manualLon !== "" ? Number(manualLon) : null,
      rating: rating ? Number(rating) : null, slope: slope ? Number(slope) : null,
      holes: holes.map((h) => ({
        number: h.number, par: Number(h.par) || 4, yardage: h.yardage ? Number(h.yardage) : null, strokeIndex: h.strokeIndex ? Number(h.strokeIndex) : null,
        teeLat: h.teeLat ?? null, teeLon: h.teeLon ?? null, greenLat: h.greenLat ?? null, greenLon: h.greenLon ?? null,
        greenPolygon: h.greenPolygon ?? null,
        bunkers: h.bunkers ?? null, hazards: h.hazards ?? null, fairways: h.fairways ?? null,
      })),
      tees,
    };
    setCourses([...courses, course]);
    resetForm();
  }
  function deleteCourse(id) {
    setCourses(courses.filter((c) => c.id !== id));
  }

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
        <div style={{ fontFamily: sans, fontSize: 13, color: C.turf }}>
          {location ? "Sorted by distance from you" : "Enable location to sort by distance"}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button style={btnGhost} onClick={requestLocation}>Use my location</button>
          <button style={btnPrimary} onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "+ Add course"}</button>
        </div>
      </div>

      {adding && (
        <div style={{ background: C.paper2, border: `1px solid ${C.line}`, borderRadius: 8, padding: 16, marginBottom: 18 }}>
          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr", gap: 12 }}>
            <Field label="Course name"><input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Holes">
              <select style={selectStyle} value={numHoles} onChange={(e) => updateHoleCount(Number(e.target.value))}>
                <option value={9}>9</option>
                <option value={18}>18</option>
              </select>
            </Field>
            <Field label="Rating (optional)"><input style={inputStyle} value={rating} onChange={(e) => { setRating(e.target.value); setRatingSource(null); }} placeholder="e.g. 71.2" /></Field>
            <Field label="Slope (optional)"><input style={inputStyle} value={slope} onChange={(e) => { setSlope(e.target.value); setRatingSource(null); }} placeholder="e.g. 128" /></Field>
          </div>

          {/* rating/slope auto-fill note (19 Aug) — appears once picking a course (by name search
              or "Find courses near me") triggers a successful GolfCourseAPI match; see
              applyCourseRating. Deliberately just this one small line rather than a status panel
              like the OSM section below has, per explicit "already extremely cluttered" feedback
              — this is a bonus, silent-on-failure lookup, not a step the user has to look at. */}
          {ratingSource && (
            <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: -8, marginBottom: 14 }}>
              ✓ Rating/Slope from GolfCourseAPI — matched "{ratingSource}". Double-check against your tees before saving; edit above if it's wrong.
            </div>
          )}

          <div style={{ background: C.paper, border: `1px solid ${C.line}`, borderRadius: 6, padding: 12, marginBottom: 14 }}>
            <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 8 }}>
              Search OpenStreetMap — pulls the course location, and where it's been mapped in detail, real hole-by-hole par, stroke index and distance.
            </div>
            <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
              <input style={inputStyle} placeholder="Course name + city" value={osmQuery} onChange={(e) => setOsmQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && searchOSM()} />
              <button style={{ ...btnGhost, flexShrink: 0 }} onClick={searchOSM} disabled={osmLoading || nearbyLoading}>{osmLoading ? "…" : "Search"}</button>
            </div>
            <button style={{ ...btnGhost, fontSize: 12, padding: "8px 12px", width: "100%", boxSizing: "border-box", marginBottom: 8 }} onClick={findNearby} disabled={osmLoading || nearbyLoading}>
              {nearbyLoading ? "Finding courses near you…" : "📍 Find courses near me"}
            </button>
            {osmResults.length > 0 && (
              <div style={{ display: "grid", gap: 6, marginBottom: 8 }}>
                {osmResults.map((r, i) => {
                  const cached = osmCache[osmCacheKey(r)];
                  return (
                    <div key={i} onClick={() => pickOSMResult(r)} style={{ ...cardStyle, cursor: "pointer", padding: "8px 12px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                        <div style={{ fontFamily: sans, fontWeight: 700, fontSize: 13, color: C.fairway }}>{r.name}</div>
                        <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexShrink: 0 }}>
                          {r.distanceMi != null && <span style={{ fontSize: 11, color: C.turf, fontFamily: sans }}>{r.distanceMi.toFixed(1)} mi</span>}
                          {cached && <span title={`Cached ${new Date(cached.cachedAt).toLocaleDateString()} — loads instantly, no network needed`} style={{ fontSize: 11, color: C.turf, fontFamily: sans }}>🗄 cached</span>}
                        </div>
                      </div>
                      <div style={{ fontFamily: sans, fontSize: 11, color: C.turf }}>{r.displayName}</div>
                    </div>
                  );
                })}
              </div>
            )}
            {osmStatus && <div style={{ fontFamily: sans, fontSize: 12, color: C.turf }}>{osmStatus}</div>}
            {(osmFailed || osmFromCache) && lastOSMCandidate && (
              <button style={{ ...btnGhost, fontSize: 12, padding: "6px 12px", marginTop: 8 }} onClick={refreshOSMHoles} disabled={osmLoading}>
                {osmLoading ? "Checking…" : osmFailed ? "↻ Retry hole lookup" : "↻ Refresh from OpenStreetMap"}
              </button>
            )}
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, marginBottom: showManualHelpers ? 8 : 4 }}>
            <div style={{ fontFamily: sans, fontSize: 12, color: C.turf }}>
              Or set the pin manually: enter latitude/longitude below.
            </div>
            <button
              title="More options — search Google Maps or use your current location"
              onClick={() => setShowManualHelpers(!showManualHelpers)}
              style={{
                flexShrink: 0, background: "transparent", border: `1px solid ${C.line}`, borderRadius: 5,
                width: 28, height: 28, cursor: "pointer", color: C.turf, fontSize: 16, lineHeight: "26px", padding: 0,
              }}
            >
              ⋯
            </button>
          </div>
          {showManualHelpers && (
            <div style={{ display: "flex", gap: 8, alignItems: "flex-end", marginBottom: 10, flexWrap: "wrap" }}>
              <button style={{ ...btnGhost, padding: "8px 12px", fontSize: 12 }} onClick={openInMaps}>🔍 Search "{name.trim() || "course name"}" on Google Maps ↗</button>
              <button style={{ ...btnGhost, padding: "8px 12px", fontSize: 12 }} onClick={useMyLocation}>Use my current location instead</button>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 10 }}>
            <Field label="Latitude">
              <input style={inputStyle} type="number" step="any" placeholder="e.g. 33.5031" value={manualLat} onChange={(e) => setManualLat(e.target.value)} />
            </Field>
            <Field label="Longitude">
              <input style={inputStyle} type="number" step="any" placeholder="e.g. -86.8085" value={manualLon} onChange={(e) => setManualLon(e.target.value)} />
            </Field>
          </div>

          <div style={{ maxHeight: 320, overflowY: "auto", border: `1px solid ${C.line}`, borderRadius: 6 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed", fontFamily: mono, fontSize: 13 }}>
              <colgroup>
                <col style={{ width: "12%" }} /><col style={{ width: "16%" }} /><col style={{ width: "30%" }} /><col style={{ width: "24%" }} /><col style={{ width: "18%" }} />
              </colgroup>
              <thead>
                <tr style={{ background: C.paper, position: "sticky", top: 0 }}>
                  <th style={holeThStyle}>Hole</th><th style={holeThStyle}>Par</th><th style={holeThStyle}>Dist ({distanceUnit === "m" ? "m" : "yd"})</th><th style={holeThStyle}>Str. Idx</th><th style={holeThStyle}>GPS</th>
                </tr>
              </thead>
              <tbody>
                {holes.map((h, i) => (
                  <tr key={i}>
                    <td style={holeTdStyle}>{h.number}</td>
                    <td style={holeTdStyle}>
                      <select style={holeSelectStyle} value={h.par} onChange={(e) => updateHole(i, "par", e.target.value)}>
                        {[3, 4, 5].map((p) => <option key={p} value={p}>{p}</option>)}
                      </select>
                    </td>
                    <td style={holeTdStyle}>
                      <input style={{ ...inputStyle, padding: "4px 3px", fontSize: 13, textAlign: "center" }}
                        value={displayDistance(h.yardage, distanceUnit)}
                        onChange={(e) => updateHole(i, "yardage", toYardsFromInput(e.target.value, distanceUnit))}
                        placeholder={distanceUnit === "m" ? "m" : "yds"} />
                    </td>
                    <td style={holeTdStyle}>
                      <select style={holeSelectStyle} value={h.strokeIndex} onChange={(e) => updateHole(i, "strokeIndex", e.target.value)}>
                        <option value="">–</option>
                        {Array.from({ length: 18 }, (_, k) => k + 1).map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </td>
                    <td style={holeTdStyle} title={h.greenLat != null ? "Tee/green GPS from OpenStreetMap — live distance & drive tracking available" : "No GPS data for this hole"}>
                      {h.greenLat != null ? "📍" : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: 16 }}>
            <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginBottom: 8 }}>Tee boxes</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <span style={{ width: 10, height: 10, borderRadius: "50%", display: "inline-block", background: TEE_PRESETS.find((p) => p.name === teeColor)?.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
              <span style={{ fontFamily: sans, fontSize: 12, color: C.turf }}>The par/distance table above is from the</span>
              <select style={selectStyle} value={teeColor} onChange={(e) => handleTeeColorChange(e.target.value)}>
                {TEE_PRESETS.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
              </select>
              <span style={{ fontFamily: sans, fontSize: 12, color: C.turf }}>tees</span>
            </div>

            {/* OSM-detected tees (t.fromOSM) render as a compact single-line row rather than a
                full per-hole yardage grid — added 13 Aug at the user's request, after the
                original stacked-block layout (every extra tee showing its own editable 18-value
                grid, even auto-detected ones) read as confusing ("the following blocks for the
                colors seem to decide random color tees"). Auto-detected data is now sanity-
                checked and only ever stored when it covers every hole (see buildOSMTeeSets), so
                it no longer needs a value-by-value review here — trust it, show it compactly,
                and let the course be edited afterward if a specific number still looks wrong.
                Manually-added tees (no fromOSM flag) keep the full editable grid below, since
                that's the only way to actually enter their numbers. */}
            {extraTees.map((t, i) => t.fromOSM ? (
              <div key={t.id} style={{ background: C.paper, border: `1px solid ${C.line}`, borderRadius: 6, padding: "8px 10px", marginBottom: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ width: 10, height: 10, borderRadius: "50%", display: "inline-block", background: t.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                <span style={{ fontFamily: sans, fontSize: 13, fontWeight: 600, color: C.ink }}>{t.name}</span>
                {/* the actual number of holes this tee has real OSM data for — NOT `holes.length`
                    (the display table is padded to 9/18 rows even when OSM only mapped fewer),
                    so this never overstates coverage on a partially-mapped course */}
                <span title="Detected from colour-tagged tee markers on OpenStreetMap — includes real GPS; buildOSMTeeSets only ever keeps a color once it covers every hole OSM had data for"
                  style={{ fontFamily: sans, fontSize: 10, color: C.fairway, border: `1px solid ${C.fairway}`, borderRadius: 4, padding: "2px 5px" }}>
                  📍 OSM · {Object.values(t.yardages || {}).filter(Boolean).length} holes
                </span>
                <input style={{ ...inputStyle, width: 76, marginLeft: "auto" }} placeholder="Rating" value={t.rating} onChange={(e) => updateExtraTee(i, "rating", e.target.value)} />
                <input style={{ ...inputStyle, width: 66 }} placeholder="Slope" value={t.slope} onChange={(e) => updateExtraTee(i, "slope", e.target.value)} />
                <button style={btnDanger} onClick={() => removeExtraTee(i)}>Remove</button>
              </div>
            ) : (
              <div key={t.id} style={{ background: C.paper, border: `1px solid ${C.line}`, borderRadius: 6, padding: 10, marginBottom: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                  <span style={{ width: 10, height: 10, borderRadius: "50%", display: "inline-block", background: t.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                  <select style={selectStyle} value={t.name} onChange={(e) => updateExtraTee(i, "name", e.target.value)}>
                    {TEE_PRESETS.some((p) => p.name === t.name) ? null : <option value={t.name}>{t.name}</option>}
                    {TEE_PRESETS.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
                  </select>
                  <input style={{ ...inputStyle, width: 80 }} placeholder="Rating" value={t.rating} onChange={(e) => updateExtraTee(i, "rating", e.target.value)} />
                  <input style={{ ...inputStyle, width: 70 }} placeholder="Slope" value={t.slope} onChange={(e) => updateExtraTee(i, "slope", e.target.value)} />
                  <button style={{ ...btnDanger, marginLeft: "auto" }} onClick={() => removeExtraTee(i)}>Remove</button>
                </div>
                <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginBottom: 6 }}>
                  Distance per hole ({distanceUnit === "m" ? "m" : "yd"}) — par and stroke index come from the table above
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(58px, 1fr))", gap: 6 }}>
                  {holes.map((h) => (
                    <div key={h.number} style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                      <span style={{ fontFamily: mono, fontSize: 10, color: C.turf }}>#{h.number}</span>
                      <input
                        style={{ ...inputStyle, width: "100%", padding: "3px 4px", fontSize: 12, textAlign: "center", boxSizing: "border-box" }}
                        value={displayDistance(t.yardages[h.number] || "", distanceUnit)}
                        onChange={(e) => updateExtraTeeYardage(i, h.number, toYardsFromInput(e.target.value, distanceUnit))}
                        placeholder={distanceUnit === "m" ? "m" : "yds"}
                      />
                    </div>
                  ))}
                </div>
              </div>
            ))}
            <button style={{ ...btnGhost, fontSize: 12 }} onClick={addExtraTee} disabled={extraTees.length >= TEE_PRESETS.length - 1}>+ Add another tee box</button>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", marginTop: 16 }}>
            <button style={{ ...btnGhost, fontSize: 12 }} onClick={autoFillStrokeIndex}>Auto-fill stroke index 1–{numHoles}</button>
            <button style={btnPrimary} onClick={saveCourse}>Save course</button>
          </div>
        </div>
      )}

      {sorted.length === 0 && !adding && (
        <div style={emptyStyle}>No courses yet. Add one to start keeping score.</div>
      )}
      <div style={{ display: "grid", gap: 10 }}>
        {sorted.map((c) => (
          <div key={c.id} style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <div style={{ fontFamily: serif, fontSize: 17, color: C.fairway }}>{c.name}</div>
              <button style={btnDanger} onClick={() => deleteCourse(c.id)}>Remove</button>
            </div>
            <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginTop: 4 }}>
              {c.holes.length} holes · Par {parTotal(c)}
              {c.rating ? ` · Rating ${c.rating}/${c.slope || 113}` : ""}
              {location && c.lat != null ? ` · ${haversine(location.lat, location.lon, c.lat, c.lon).toFixed(1)} mi away` : ""}
            </div>
            {c.tees?.length > 1 && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                {c.tees.map((t) => (
                  <span key={t.id} style={{ display: "flex", alignItems: "center", gap: 3, fontFamily: sans, fontSize: 11, color: C.turf }}>
                    <span style={{ width: 8, height: 8, borderRadius: "50%", display: "inline-block", background: t.color, border: `1px solid ${C.line}` }} />
                    {t.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ================= PLAYERS TAB ================= */
function bagHasClub(bag, club) { return (bag || []).some((c) => c.club === club); }
function bagDistance(bag, club) { const c = (bag || []).find((c) => c.club === club); return c ? c.distanceYards : ""; }
function toggleBagClub(bag, club) {
  if (bagHasClub(bag, club)) return (bag || []).filter((c) => c.club !== club);
  return [...(bag || []), { club, distanceYards: null }];
}
function setBagDistance(bag, club, yards) {
  return (bag || []).map((c) => (c.club === club ? { ...c, distanceYards: yards } : c));
}

function GolfBagEditor({ bag, onChange, distanceUnit }) {
  return (
    // minmax(0, 1fr) (not plain 1fr) lets each column shrink below its content's natural
    // width instead of forcing the grid wider than its container — combined with the
    // abbreviated labels below and minWidth:0 on the row/input, this is what actually keeps
    // the whole editor inside the card instead of needing horizontal scroll.
    <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "4px 10px", width: "100%", boxSizing: "border-box" }}>
      {CLUBS.map((club) => {
        const has = bagHasClub(bag, club);
        const yards = bagDistance(bag, club);
        return (
          <div key={club} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 0", minWidth: 0 }}>
            <label title={club} style={{ display: "flex", alignItems: "center", gap: 5, fontFamily: sans, fontSize: 13, color: C.ink, cursor: "pointer", flexShrink: 0 }}>
              <input type="checkbox" checked={has} onChange={() => onChange(toggleBagClub(bag, club))} />
              {CLUB_ABBREV[club] || club}
            </label>
            {has && (
              <input
                type="number"
                style={{ ...inputStyle, width: 56, minWidth: 0, padding: "5px 6px" }}
                placeholder={distanceUnit === "m" ? "m" : "yds"}
                value={displayDistance(yards, distanceUnit)}
                onChange={(e) => onChange(setBagDistance(bag, club, toYardsFromInput(e.target.value, distanceUnit)))}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function PlayersTab({ players, setPlayers, distanceUnit, mePlayerId, setMePlayerId, voiceWakeWord, setVoiceWakeWord }) {
  const [name, setName] = useState("");
  const [expanded, setExpanded] = useState(null);
  const [wakeWordDraft, setWakeWordDraft] = useState(voiceWakeWord || "");

  useEffect(() => { setWakeWordDraft(voiceWakeWord || ""); }, [voiceWakeWord]);

  function addPlayer() {
    if (!name.trim()) return;
    setPlayers([...players, { id: uid(), name: name.trim(), differentials: [], shotStats: [], bag: [] }]);
    setName("");
  }
  function deletePlayer(id) {
    setPlayers(players.filter((p) => p.id !== id));
    if (mePlayerId === id) setMePlayerId(null);
  }
  function updateBag(pid, nextBag) {
    setPlayers(players.map((p) => (p.id === pid ? { ...p, bag: nextBag } : p)));
  }
  const effectiveWakeWord = (voiceWakeWord || "").trim() || "Gaddy";

  return (
    <div>
      <div style={{ ...cardStyle, marginBottom: 18 }}>
        <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginBottom: 6 }}>
          Voice caddy name
        </div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 10 }}>
          Say "Hey {effectiveWakeWord}" to trigger voice commands during a round. "Gaddy" (a play on
          "caddy") doesn't transcribe reliably for everyone — pick something your phone hears clearly,
          like your own name or "Charlie". Applies to every round on this device, for anyone using it.
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            style={{ ...inputStyle, maxWidth: 220 }}
            placeholder="Gaddy"
            value={wakeWordDraft}
            onChange={(e) => setWakeWordDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && setVoiceWakeWord(wakeWordDraft.trim())}
          />
          <button style={btnGhost} onClick={() => setVoiceWakeWord(wakeWordDraft.trim())}>Save</button>
          {(voiceWakeWord || "").trim() && (
            <button style={{ ...btnGhost, borderColor: C.flag, color: C.flag }} onClick={() => { setWakeWordDraft(""); setVoiceWakeWord(""); }}>
              Reset to "Gaddy"
            </button>
          )}
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
        <input style={inputStyle} placeholder="Player name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addPlayer()} />
        <button style={btnPrimary} onClick={addPlayer}>Add player</button>
      </div>
      {players.length === 0 && <div style={emptyStyle}>No players yet. Add yourself and your foursome.</div>}
      <div style={{ display: "grid", gap: 10 }}>
        {players.map((p) => {
          const idx = computeHandicapIndex(p.differentials.map((d) => d.value));
          const stats = computeShotStats(p.shotStats);
          const isOpen = expanded === p.id;
          return (
            <div key={p.id} style={cardStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer" }} onClick={() => setExpanded(isOpen ? null : p.id)}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    title={mePlayerId === p.id ? "This is you — suggested clubs & voice caddy use your bag" : "Mark as you, for club suggestions and voice caddy"}
                    onClick={(e) => { e.stopPropagation(); setMePlayerId(mePlayerId === p.id ? null : p.id); }}
                    style={{ background: "transparent", border: "none", cursor: "pointer", fontSize: 16, padding: 0, lineHeight: 1 }}
                  >
                    {mePlayerId === p.id ? "⭐" : "☆"}
                  </button>
                  <div style={{ fontFamily: serif, fontSize: 17, color: C.fairway }}>{p.name}</div>
                  {(p.bag || []).length > 0 && <span title={`${p.bag.length} clubs in bag`} style={{ fontSize: 14 }}>🎒</span>}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div style={{ fontFamily: mono, fontSize: 15, color: C.ink }}>
                    {idx != null ? `HI ${idx.toFixed(1)}` : "HI —"}
                  </div>
                  <button style={btnDanger} onClick={(e) => { e.stopPropagation(); deletePlayer(p.id); }}>Remove</button>
                </div>
              </div>
              {isOpen && (
                <div style={{ marginTop: 10, borderTop: `1px solid ${C.line}`, paddingTop: 10 }}>
                  {p.differentials.length === 0 ? (
                    <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginBottom: 12 }}>
                      No stroke-play rounds recorded yet. Handicap index needs at least 3 rounds to estimate.
                    </div>
                  ) : (
                    <>
                      <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 6 }}>
                        {p.differentials.length} round{p.differentials.length !== 1 ? "s" : ""} on file · using best {countToUse(p.differentials.length) || 0} differential{countToUse(p.differentials.length) === 1 ? "" : "s"}
                      </div>
                      <table style={{ width: "100%", fontFamily: mono, fontSize: 12, borderCollapse: "collapse", marginBottom: 14 }}>
                        <thead><tr><th style={thStyle}>Date</th><th style={thStyle}>Course</th><th style={thStyle}>Differential</th></tr></thead>
                        <tbody>
                          {[...p.differentials].reverse().map((d, i) => (
                            <tr key={i}><td style={tdStyle}>{d.date}</td><td style={tdStyle}>{d.courseName}</td><td style={tdStyle}>{d.value.toFixed(1)}</td></tr>
                          ))}
                        </tbody>
                      </table>
                    </>
                  )}
                  <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginBottom: 6 }}>Shot shape</div>
                  {stats.par45Count === 0 && stats.par3Count === 0 ? (
                    <div style={{ fontFamily: sans, fontSize: 13, color: C.turf }}>No drive/tee shot data logged yet.</div>
                  ) : (
                    <div style={{ fontFamily: sans, fontSize: 13, color: C.ink, display: "grid", gap: 4 }}>
                      {stats.par45Count > 0 && (
                        <div>Par 4/5 drives ({stats.par45Count}): <b>{stats.fairwayPct}%</b> fairway · {stats.leftPct}% left · {stats.rightPct}% right</div>
                      )}
                      {stats.par3Count > 0 && (
                        <div>Par 3 tee shots ({stats.par3Count}): <b>{stats.girPct}%</b> on the green · {stats.par3LeftPct}% left · {stats.par3RightPct}% right · {stats.par3LongPct}% long · {stats.par3ShortPct}% short</div>
                      )}
                    </div>
                  )}
                  <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, margin: "14px 0 6px" }}>
                    Golf bag {(p.bag || []).length > 0 ? `(${p.bag.length})` : ""}
                  </div>
                  <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 8 }}>
                    Select the clubs {p.name} carries and each one's typical carry distance. Used to suggest a club during a round
                    when {p.name} is marked ⭐ as the current player — never affects scoring or history on its own.
                  </div>
                  <GolfBagEditor bag={p.bag || []} onChange={(next) => updateBag(p.id, next)} distanceUnit={distanceUnit} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ================= BETTER BALL HOLE CARD ================= */
function defaultBBHole() {
  return { rounds: [{ continueWith: null, shapeA: null, shapeB: null, penaltyA: null, penaltyB: null, penalty: null }], onGreen: false, puttMode: null, betterPutts: "", ownPutts: { A: "", B: "" } };
}

/* Works out, for whichever player is marked ⭐ "you", which shot (if any) is next to record —
   the tee shot if it hasn't been marked yet, otherwise the first not-yet-marked shot after that
   for whichever ball they're currently playing. Used both to anchor the auto shot-stop detector
   and to figure out what "Hey Gaddy, record shot" should do. Pure function (all inputs passed
   in explicitly) so it works the same whether called from a live render or from the voice-caddy
   callback's ref-captured snapshot of state — and so it can be unit tested without a browser.
   Returns null when there's nothing sensible to record right now (no course/hole GPS, "you"
   isn't marked, "you" aren't in this hole's group, or the ball is already close enough to the
   green that this is assumed to be short-game/putting rather than a full shot). */
function computePendingShot({ hole, format, mePlayerId, selected, scores, bbState, team1Ids, team2Ids, greenTarget = "back" }) {
  if (!mePlayerId || !hole || hole.teeLat == null) return null;
  const NEAR_GREEN_YARDS = 30; // inside this range, assume chipping/putting — stop prompting for full shots

  if (format === "stroke") {
    if (!selected.includes(mePlayerId)) return null;
    const cell = scores[mePlayerId]?.[hole.number] || {};
    const isDrive = cell.driveLat == null;
    let anchor;
    if (isDrive) {
      anchor = { lat: hole.teeLat, lon: hole.teeLon };
    } else {
      const extra = cell.extraShots || [];
      anchor = extra.length ? { lat: extra[extra.length - 1].lat, lon: extra[extra.length - 1].lon } : { lat: cell.driveLat, lon: cell.driveLon };
    }
    const aimGreen = anchor ? greenAimPoint(anchor.lat, anchor.lon, hole, greenTarget) : null;
    const remaining = aimGreen && anchor ? haversineYards(anchor.lat, anchor.lon, aimGreen.lat, aimGreen.lon) : null;
    if (!isDrive && remaining != null && remaining < NEAR_GREEN_YARDS) return null;
    return { kind: "stroke", hole, anchor, isDrive };
  }

  // better ball — can only sensibly track whichever of the two teams "you" are on
  let teamKey = null, who = null;
  if ((team1Ids || []).includes(mePlayerId)) { teamKey = "team1"; who = team1Ids[0] === mePlayerId ? "A" : "B"; }
  else if ((team2Ids || []).includes(mePlayerId)) { teamKey = "team2"; who = team2Ids[0] === mePlayerId ? "A" : "B"; }
  if (!teamKey) return null;

  const s = bbState[teamKey]?.[hole.number] || defaultBBHole();
  const driveLatField = who === "A" ? "driveLatA" : "driveLatB";
  const driveLonField = who === "A" ? "driveLonA" : "driveLonB";
  const isDrive = s.rounds[0]?.[driveLatField] == null;
  if (isDrive) return { kind: "bb", hole, teamKey, who, anchor: { lat: hole.teeLat, lon: hole.teeLon }, isDrive: true };

  let roundIndex = null;
  for (let i = s.rounds.length - 1; i >= 1; i--) {
    if (s.rounds[i - 1].continueWith === who && s.rounds[i].lat == null) { roundIndex = i; break; }
  }
  if (roundIndex == null) return null; // not currently "your" ball, or nothing pending
  const anchor = roundIndex === 1
    ? (s.rounds[0][driveLatField] != null ? { lat: s.rounds[0][driveLatField], lon: s.rounds[0][driveLonField] } : { lat: hole.teeLat, lon: hole.teeLon })
    : (s.rounds[roundIndex - 1].lat != null ? { lat: s.rounds[roundIndex - 1].lat, lon: s.rounds[roundIndex - 1].lon } : null);
  if (!anchor) return null;
  const aimGreen = greenAimPoint(anchor.lat, anchor.lon, hole, greenTarget);
  const remaining = aimGreen ? haversineYards(anchor.lat, anchor.lon, aimGreen.lat, aimGreen.lon) : null;
  if (remaining != null && remaining < NEAR_GREEN_YARDS) return null;
  return { kind: "bb", hole, teamKey, who, anchor, isDrive: false, roundIndex };
}
/* penalty strokes actually counting toward the score (15 Aug) — for round 0 (the tee shot,
   where BOTH players' drives are recorded together in one entry) only the ball the team ended
   up continuing with matters: if the non-continuing player's drive was penalized, that ball was
   abandoned anyway and its penalty shouldn't inflate the score. For every later round only one
   player's shot is ever tracked, so its own `penalty` field always applies directly. */
function bbPenaltyStrokes(rounds) {
  let n = 0;
  (rounds || []).forEach((r, i) => {
    if (i === 0) {
      if (r.continueWith === "A" && r.penaltyA) n += 1;
      if (r.continueWith === "B" && r.penaltyB) n += 1;
    } else if (r.penalty) {
      n += 1;
    }
  });
  return n;
}
function bbHoleScore(state) {
  if (!state || !state.onGreen || !state.puttMode) return null;
  const pre = state.rounds.length + bbPenaltyStrokes(state.rounds);
  /* checks use "entered at all" (not blank/null) rather than truthy, since a hole-out or
     chip-in is a legitimate 0-putt entry (15 Aug) — `!putts`/`!a`/`!b` would wrongly treat a
     real "0" as "not entered yet" and hide the score. */
  if (state.puttMode === "better") {
    if (state.betterPutts === "" || state.betterPutts == null) return null;
    const putts = Number(state.betterPutts);
    if (isNaN(putts)) return null;
    return pre + putts;
  }
  const rawA = state.ownPutts.A, rawB = state.ownPutts.B;
  if (rawA === "" || rawA == null || rawB === "" || rawB == null) return null;
  const a = Number(rawA), b = Number(rawB);
  if (isNaN(a) || isNaN(b)) return null;
  return pre + Math.min(a, b);
}

/* Putt-count entry as a tap-only popup (15 Aug) — replaces the old <input type="number"> which
   popped the device keyboard just to enter a 1-2 digit number. Six same-size buttons: 1-5 plus a
   "+" that swaps the grid to 6-10 (with a "‹ back" to return) for the rare longer putt. */
const puttPickerBtnStyle = {
  fontFamily: mono, fontSize: 20, fontWeight: 700, color: C.ink,
  background: C.white, border: `1.5px solid ${C.line}`, borderRadius: 8,
  aspectRatio: "1 / 1", width: "100%", cursor: "pointer", padding: 0,
  display: "flex", alignItems: "center", justifyContent: "center",
};
function PuttPickerModal({ title, onSelect, onClose }) {
  const [extended, setExtended] = useState(false);
  // starts at 0 (not 1) — a hole-out/chip-in means no putt was needed at all, which is a real,
  // selectable outcome (15 Aug), not something outside the range. "+" still covers the rare
  // longer putt (5-9).
  const nums = extended ? [5, 6, 7, 8, 9] : [0, 1, 2, 3, 4];
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }} onClick={onClose}>
      <div style={{ background: C.paper, borderRadius: 10, padding: 18, width: "100%", maxWidth: 300 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 12, textAlign: "center" }}>{title}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
          {nums.map((n) => (
            <button key={n} style={puttPickerBtnStyle} onClick={() => onSelect(n)}>{n}</button>
          ))}
          {!extended ? (
            <button style={puttPickerBtnStyle} onClick={() => setExtended(true)}>+</button>
          ) : (
            <button style={{ ...puttPickerBtnStyle, fontSize: 13 }} onClick={() => setExtended(false)}>‹ back</button>
          )}
        </div>
        <button style={{ ...btnGhost, width: "100%", marginTop: 14, boxSizing: "border-box" }} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

/* Penalty-stroke recording (15 Aug) — attached per shot (not per hole), per the user's own
   choice: "the drive went OB" and "the approach found water" need to read as two different
   things. Each shot-recording site (Stroke Play's drive + each extra shot; Better Ball's round-0
   drive per player + each later approach round) gets its own small badge button that opens this
   picker. Picking a type — or "Remove penalty" to clear one — is round-tripped through the
   caller, which is responsible for adding/removing the +1 stroke (see applyStrokePenalty in
   StrokeHoleCard and the penalty-aware bbHoleScore/bbPenaltyStrokes for Better Ball) so the
   score reflects it immediately rather than relying on the user to remember to account for it
   themselves. */
const PENALTY_TYPES = [
  { key: "OB", label: "OB", desc: "Out of bounds" },
  { key: "HZ", label: "HZ", desc: "Water hazard" },
  { key: "UP", label: "UP", desc: "Unplayable" },
  { key: "LB", label: "LB", desc: "Lost ball" },
];
function PenaltyPickerModal({ title, value, onSelect, onClose }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }} onClick={onClose}>
      <div style={{ background: C.paper, borderRadius: 10, padding: 18, width: "100%", maxWidth: 320 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway, marginBottom: 4, textAlign: "center" }}>{title}</div>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginBottom: 12, textAlign: "center" }}>Adds 1 penalty stroke to this hole</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 10 }}>
          {PENALTY_TYPES.map((p) => (
            <button
              key={p.key}
              onClick={() => onSelect(p.key)}
              style={{
                fontFamily: sans, fontSize: 13, fontWeight: 700, padding: "14px 8px", borderRadius: 8, cursor: "pointer",
                border: `1.5px solid ${value === p.key ? C.flag : C.line}`,
                background: value === p.key ? C.flag : C.white,
                color: value === p.key ? C.white : C.ink,
                display: "flex", flexDirection: "column", gap: 3, alignItems: "center",
              }}
            >
              <span style={{ fontSize: 16 }}>{p.label}</span>
              <span style={{ fontSize: 9.5, fontWeight: 500, opacity: 0.85 }}>{p.desc}</span>
            </button>
          ))}
        </div>
        {value && (
          <button style={{ ...btnGhost, width: "100%", marginTop: 10, boxSizing: "border-box", borderColor: C.flag, color: C.flag }} onClick={() => onSelect(null)}>
            Remove penalty
          </button>
        )}
        <button style={{ ...btnGhost, width: "100%", marginTop: 8, boxSizing: "border-box" }} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
/* `style` lets call sites override width/padding/fontSize for the handful of spots where the
   badge sits inline in a tight row (an extra shot's club select, a Better Ball round>0 line)
   instead of its own full-width row — base defaults (25 Sep, per explicit report: "the penalty
   buttons are still resizing all over the place") are a FIXED width/height matching the primary
   Mark drive/+Next shot buttons, so the badge's box no longer grows/shrinks with its own label
   text ("+ Penalty (drive)" vs "⚠ OB" etc.) — only the text itself truncates (ellipsis) if it
   ever doesn't fit. */
function PenaltyBadgeButton({ value, onClick, label = "+ Penalty", style }) {
  return (
    <button
      onClick={onClick}
      style={{
        fontSize: 12.5, fontFamily: sans, fontWeight: 700, padding: "10px 8px", borderRadius: 5, cursor: "pointer",
        border: `1px solid ${value ? C.flag : C.line}`,
        background: value ? C.flag : C.white,
        color: value ? C.white : C.turf,
        width: "100%", boxSizing: "border-box",
        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        ...style,
      }}
    >
      {value ? `⚠ ${value}` : label}
    </button>
  );
}

function BetterBallHoleCard({ hole, teamKey, teamColor, teamLabel, playerAName, playerBName, playerAId, playerBId, state, onUpdate, onMarkDrive, onMarkShot, livePos, distanceUnit, mePlayerId, meBag, course, teeAssign, greenTarget = "back", rangefinderPlaysAsYards, alert }) {
  const s = state || defaultBBHole();
  const [puttPickerFor, setPuttPickerFor] = useState(null); // null | "A" | "B"
  const [penaltyTarget, setPenaltyTarget] = useState(null); // null | { roundIdx, who: "A"|"B"|null }
  const aimGreen = livePos ? greenAimPoint(livePos.lat, livePos.lon, hole, greenTarget) : null;
  const remainingYards = aimGreen && livePos ? haversineYards(livePos.lat, livePos.lon, aimGreen.lat, aimGreen.lon) : null;
  /* two variants (16 Aug): the tee-shot drive slots (round 0) may suggest the Driver, everything
     after (round > 0, approach shots) may not — see suggestClub's opts.excludeDriver. */
  const suggestionForDrive = meBag?.length > 0 ? formatClubSuggestion(suggestClub(meBag, remainingYards)) : null;
  const suggestionForApproach = meBag?.length > 0 ? formatClubSuggestion(suggestClub(meBag, remainingYards, { excludeDriver: true })) : null;
  const topSuggestion = s.rounds.length === 1 ? suggestionForDrive : suggestionForApproach;
  const unitLabel = distanceUnit === "m" ? "m" : "y";
  const courseTees = course ? getCourseTees(course) : [];
  const defaultTeeId = courseTees[0]?.id;
  function teeInfoFor(pid) {
    const teeId = teeAssign?.[pid] || defaultTeeId;
    const tee = courseTees.find((t) => t.id === teeId);
    if (!tee || teeId === defaultTeeId) return null;
    const teeHole = course ? getTeeHole(course, teeId, hole.number) : null;
    return { tee, yardage: teeHole?.yardage };
  }
  const teeInfoA = teeInfoFor(playerAId);
  const teeInfoB = teeInfoFor(playerBId);

  function patch(next) { onUpdate({ ...s, ...next }); }
  function patchRound(i, next) {
    const rounds = [...s.rounds];
    rounds[i] = { ...rounds[i], ...next };
    patch({ rounds });
  }
  function addRound() {
    patch({ rounds: [...s.rounds, { continueWith: null, shapeA: null, shapeB: null, penaltyA: null, penaltyB: null, penalty: null }] });
  }
  function removeLastRound() {
    if (s.rounds.length <= 1) return;
    patch({ rounds: s.rounds.slice(0, -1) });
  }
  const lastRound = s.rounds[s.rounds.length - 1];
  const score = bbHoleScore(s);
  const liveLabel = score != null ? score : s.onGreen ? `${s.rounds.length}+` : `${s.rounds.length}`;
  /* whose ball actually reached the green — the "On the green →" button (below) is disabled
     until the last approach round's continueWith is set, so this is always resolvable once
     s.onGreen is true. Surfaced prominently in the on-green panel per the user's 14 Aug report:
     with two players both reaching the green, it wasn't at all clear which of their two balls
     the team was now putting with — this is the fix. */
  const onGreenWho = lastRound?.continueWith || null;
  const onGreenName = onGreenWho === "A" ? playerAName : onGreenWho === "B" ? playerBName : null;
  /* whose putt "scored the point" for the hole — now that both players' putt counts are always
     collected (15 Aug), regardless of puttMode, this is a straight comparison of the two. Only
     resolvable once both are actually entered. */
  const puttNumA = s.ownPutts?.A !== "" && s.ownPutts?.A != null ? Number(s.ownPutts.A) : null;
  const puttNumB = s.ownPutts?.B !== "" && s.ownPutts?.B != null ? Number(s.ownPutts.B) : null;
  const pointWinner = puttNumA != null && puttNumB != null
    ? (puttNumA < puttNumB ? "A" : puttNumB < puttNumA ? "B" : "tie")
    : null;
  const pointWinnerName = pointWinner === "A" ? playerAName : pointWinner === "B" ? playerBName : null;

  return (
    <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: "10px 12px", background: C.white, flex: 1, minWidth: 260, maxWidth: "100%", boxSizing: "border-box" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
        <div style={{ fontFamily: sans, fontWeight: 700, fontSize: 13, color: teamColor, textTransform: "uppercase", letterSpacing: "0.04em" }}>{teamLabel}</div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
          <div style={{ fontFamily: mono, fontSize: 20, fontWeight: 700, color: C.ink }}>{liveLabel}</div>
          {score == null && <div style={{ fontFamily: sans, fontSize: 11, color: C.turf }}>shots so far</div>}
        </div>
      </div>
      {remainingYards != null && (
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginBottom: 6 }}>
          📍 {Math.round(displayDistance(remainingYards, distanceUnit))}{distanceUnit === "m" ? "m" : "y"} to green (live)
          <RangefinderNote playsAsYards={rangefinderPlaysAsYards} distanceUnit={distanceUnit} />
          {topSuggestion && <span style={{ color: C.fairway, fontWeight: 700, marginLeft: 6 }}>🎒 {topSuggestion}</span>}
        </div>
      )}

      {!s.onGreen && (
        <div style={{ display: "grid", gap: 6 }}>
          {s.rounds.map((r, i) => {
            const label = i === 0 ? (hole.par === 3 ? "Tee shots" : "Drives") : `Shot round ${i + 1}`;
            return (
              <div key={i} style={{ fontFamily: sans, fontSize: 13 }}>
                <div style={{ color: C.turf, marginBottom: 3, fontWeight: 600 }}>{label}</div>
                {i === 0 && (
                  <div style={{ display: "flex", gap: 10, marginBottom: 4 }}>
                    <div>
                      {playerAName}
                      {teeInfoA && (
                        <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 1, marginBottom: 2 }}>
                          <span style={{ width: 7, height: 7, borderRadius: "50%", display: "inline-block", background: teeInfoA.tee.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                          <span style={{ fontFamily: sans, fontSize: 10, color: C.turf }}>
                            {teeInfoA.tee.name}{teeInfoA.yardage ? ` · ${displayDistance(teeInfoA.yardage, distanceUnit)}${unitLabel}` : ""}
                          </span>
                        </div>
                      )}
                      <ShapeSelector par={hole.par} value={r.shapeA} onChange={(v) => patchRound(i, { shapeA: v })} />
                      {hole.teeLat != null && (
                        <div style={{ position: "relative", display: "inline-block", marginTop: 6 }}>
                          <button style={{ ...btnGhost, fontSize: 11.5, padding: "8px 8px" }} onClick={() => onMarkDrive && onMarkDrive("A")}>
                            {r.driveYardsA ? `📍 ${Math.round(displayDistance(r.driveYardsA, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : "📍 Mark"}
                          </button>
                          {alert && alert.isDrive && alert.who === "A" && <ShotAlertBadge />}
                        </div>
                      )}
                      <select style={{ ...inputStyle, width: 96, padding: "7px 4px", fontSize: 12, marginTop: 6 }} value={r.clubA || ""} onChange={(e) => patchRound(i, { clubA: e.target.value || null })}>
                        <option value="">Club —</option>
                        {CLUBS.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                      {playerAId === mePlayerId && suggestionForDrive && !r.clubA && (
                        <div style={{ fontSize: 10, color: C.fairway, fontWeight: 700, marginTop: 2 }}>🎒 {suggestionForDrive}?</div>
                      )}
                      <div style={{ marginTop: 4 }}>
                        <PenaltyBadgeButton value={r.penaltyA} onClick={() => setPenaltyTarget({ roundIdx: i, who: "A" })} />
                      </div>
                    </div>
                    <div>
                      {playerBName}
                      {teeInfoB && (
                        <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 1, marginBottom: 2 }}>
                          <span style={{ width: 7, height: 7, borderRadius: "50%", display: "inline-block", background: teeInfoB.tee.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                          <span style={{ fontFamily: sans, fontSize: 10, color: C.turf }}>
                            {teeInfoB.tee.name}{teeInfoB.yardage ? ` · ${displayDistance(teeInfoB.yardage, distanceUnit)}${unitLabel}` : ""}
                          </span>
                        </div>
                      )}
                      <ShapeSelector par={hole.par} value={r.shapeB} onChange={(v) => patchRound(i, { shapeB: v })} />
                      {hole.teeLat != null && (
                        <div style={{ position: "relative", display: "inline-block", marginTop: 6 }}>
                          <button style={{ ...btnGhost, fontSize: 11.5, padding: "8px 8px" }} onClick={() => onMarkDrive && onMarkDrive("B")}>
                            {r.driveYardsB ? `📍 ${Math.round(displayDistance(r.driveYardsB, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : "📍 Mark"}
                          </button>
                          {alert && alert.isDrive && alert.who === "B" && <ShotAlertBadge />}
                        </div>
                      )}
                      <select style={{ ...inputStyle, width: 96, padding: "7px 4px", fontSize: 12, marginTop: 6 }} value={r.clubB || ""} onChange={(e) => patchRound(i, { clubB: e.target.value || null })}>
                        <option value="">Club —</option>
                        {CLUBS.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                      {playerBId === mePlayerId && suggestionForDrive && !r.clubB && (
                        <div style={{ fontSize: 10, color: C.fairway, fontWeight: 700, marginTop: 2 }}>🎒 {suggestionForDrive}?</div>
                      )}
                      <div style={{ marginTop: 4 }}>
                        <PenaltyBadgeButton value={r.penaltyB} onClick={() => setPenaltyTarget({ roundIdx: i, who: "B" })} />
                      </div>
                    </div>
                  </div>
                )}
                {i > 0 && (() => {
                  const whoHit = s.rounds[i - 1].continueWith;
                  const hitName = whoHit === "A" ? playerAName : whoHit === "B" ? playerBName : null;
                  const hitId = whoHit === "A" ? playerAId : whoHit === "B" ? playerBId : null;
                  if (!hitName) return null;
                  return (
                    <div style={{ marginBottom: 4, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ color: C.turf }}>{hitName}:</span>
                      {hole.teeLat != null && (
                        <div style={{ position: "relative", display: "inline-block" }}>
                          <button style={{ ...btnGhost, fontSize: 11.5, padding: "8px 8px" }} onClick={() => onMarkShot && onMarkShot(whoHit, i)}>
                            {r.shotYards != null ? `📍 ${Math.round(displayDistance(r.shotYards, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : "📍 Mark shot"}
                          </button>
                          {alert && !alert.isDrive && alert.roundIndex === i && alert.who === whoHit && <ShotAlertBadge />}
                        </div>
                      )}
                      <select style={{ ...inputStyle, width: 96, padding: "7px 4px", fontSize: 12 }} value={r.club || ""} onChange={(e) => patchRound(i, { club: e.target.value || null })}>
                        <option value="">Club —</option>
                        {CLUBS.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                      {hitId === mePlayerId && suggestionForApproach && !r.club && (
                        <span style={{ fontSize: 10, color: C.fairway, fontWeight: 700 }}>🎒 {suggestionForApproach}?</span>
                      )}
                      <PenaltyBadgeButton value={r.penalty} onClick={() => setPenaltyTarget({ roundIdx: i, who: null })} style={{ width: 108, flexShrink: 0, padding: "8px 8px", fontSize: 11 }} />
                    </div>
                  );
                })()}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {["A", "B"].map((who) => (
                    <button key={who}
                      onClick={() => patchRound(i, { continueWith: who })}
                      style={{
                        fontSize: 13, padding: "10px 12px", borderRadius: 5, cursor: "pointer", fontFamily: sans, fontWeight: 600,
                        border: `1px solid ${r.continueWith === who ? teamColor : C.line}`,
                        background: r.continueWith === who ? teamColor : C.white,
                        color: r.continueWith === who ? C.white : C.ink,
                      }}
                    >
                      {who === "A" ? playerAName : playerBName}'s Ball
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
          <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
            <button style={{ ...btnGhost, fontSize: 13, padding: "10px 14px" }} disabled={!lastRound.continueWith} onClick={addRound}>+ Shot</button>
            <button style={{ ...btnGhost, fontSize: 13, padding: "10px 14px", borderColor: C.flag, color: C.flag }} disabled={s.rounds.length <= 1} onClick={removeLastRound}>− Shot</button>
            <button style={{ ...btnGhost, fontSize: 13, padding: "10px 14px", borderColor: C.turf, color: C.turf }} disabled={!lastRound.continueWith} onClick={() => patch({ onGreen: true })}>On the green →</button>
          </div>
        </div>
      )}

      {s.onGreen && (
        <div style={{ fontFamily: sans, fontSize: 13 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            <span style={{ background: teamColor, color: C.white, fontSize: 10, fontWeight: 700, padding: "3px 7px", borderRadius: 4, letterSpacing: "0.03em" }}>⛳ ON THE GREEN</span>
            {onGreenName && <span style={{ fontWeight: 700, color: C.ink }}>Playing {onGreenName}'s ball</span>}
          </div>
          <div style={{ color: C.turf, marginBottom: 6 }}>{s.rounds.length} shot{s.rounds.length !== 1 ? "s" : ""} to reach the green</div>
          <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
            <button onClick={() => patch({ puttMode: "better" })} style={{ ...btnGhost, fontSize: 13, padding: "11px 14px", background: s.puttMode === "better" ? teamColor : C.white, color: s.puttMode === "better" ? C.white : teamColor, borderColor: teamColor }}>Putt better ball</button>
            <button onClick={() => patch({ puttMode: "own" })} style={{ ...btnGhost, fontSize: 13, padding: "11px 14px", background: s.puttMode === "own" ? teamColor : C.white, color: s.puttMode === "own" ? C.white : teamColor, borderColor: teamColor }}>Play own ball</button>
          </div>
          {s.puttMode && (
            <>
              {/* Both players' putts are always asked for now (15 Aug), regardless of mode —
                  the mode still controls which count is used for the hole's official score
                  (bbHoleScore: "better" uses the on-green player's count via betterPutts, "own"
                  uses the lower of the two) but the other player's count is captured too so the
                  round's putting stats ("More stats" below in History) are complete either way. */}
              <div style={{ fontFamily: sans, fontSize: 10.5, color: C.turf, marginBottom: 6 }}>
                Enter each player's putts — recorded for stats either way.
              </div>
              <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                <button onClick={() => setPuttPickerFor("A")} style={{ ...btnGhost, fontSize: 12, padding: "11px 14px", textAlign: "left", lineHeight: 1.3 }}>
                  {playerAName}<br /><b style={{ fontSize: 17, fontFamily: mono }}>{s.ownPutts.A || "—"}</b>
                </button>
                <button onClick={() => setPuttPickerFor("B")} style={{ ...btnGhost, fontSize: 12, padding: "11px 14px", textAlign: "left", lineHeight: 1.3 }}>
                  {playerBName}<br /><b style={{ fontSize: 17, fontFamily: mono }}>{s.ownPutts.B || "—"}</b>
                </button>
              </div>
              {pointWinner && (
                <div style={{ fontFamily: sans, fontSize: 12, fontWeight: 700, color: pointWinner === "tie" ? C.brass : teamColor, marginBottom: 4 }}>
                  {pointWinner === "tie" ? "🤝 Tie — both players putted the same" : `🏆 ${pointWinnerName}'s putt scored the point`}
                </div>
              )}
            </>
          )}
          <button style={{ ...btnGhost, fontSize: 12, padding: "10px 14px", marginTop: 6 }} onClick={() => patch({ onGreen: false })}>← Back off the green</button>
        </div>
      )}
      {puttPickerFor && (
        <PuttPickerModal
          key={puttPickerFor}
          title={`${puttPickerFor === "A" ? playerAName : playerBName} — putts on hole ${hole.number}`}
          onSelect={(n) => {
            const nextOwn = { ...s.ownPutts, [puttPickerFor]: String(n) };
            const patchObj = { ownPutts: nextOwn };
            // keep betterPutts (used by bbHoleScore/history for "better" mode) in sync with
            // whichever player's ball actually reached the green, derived rather than typed
            // separately now that we always collect both players' counts
            if (s.puttMode === "better" && onGreenWho) {
              patchObj.betterPutts = nextOwn[onGreenWho] || "";
            }
            patch(patchObj);
            /* auto-advance to the other player if they haven't been entered yet (15 Aug — "once
               the first player putt count is entered it auto jumps to next player putts...and
               auto close after the last players putt count is entered"). If the other player
               already has a value (this was a standalone edit of one player's count, not the
               start of a fresh pair), just close instead of forcing a march through both again. */
            const otherWho = puttPickerFor === "A" ? "B" : "A";
            const otherVal = nextOwn[otherWho];
            const otherEmpty = otherVal === "" || otherVal == null;
            setPuttPickerFor(otherEmpty ? otherWho : null);
          }}
          onClose={() => setPuttPickerFor(null)}
        />
      )}
      {penaltyTarget && (() => {
        const round = s.rounds[penaltyTarget.roundIdx];
        const field = penaltyTarget.who === "A" ? "penaltyA" : penaltyTarget.who === "B" ? "penaltyB" : "penalty";
        const currentValue = round?.[field];
        const whoName = penaltyTarget.who === "A" ? playerAName : penaltyTarget.who === "B" ? playerBName : null;
        const shotLabel = penaltyTarget.roundIdx === 0 ? "drive" : `shot ${penaltyTarget.roundIdx + 1}`;
        return (
          <PenaltyPickerModal
            title={`${whoName ? whoName + " — " : ""}penalty on ${shotLabel}, hole ${hole.number}`}
            value={currentValue}
            onSelect={(type) => {
              patchRound(penaltyTarget.roundIdx, { [field]: type });
              setPenaltyTarget(null);
            }}
            onClose={() => setPenaltyTarget(null)}
          />
        );
      })()}
    </div>
  );
}

/* shared scratch <canvas> for measuring text width (19 Aug, see HoleDataCluster below) — a single
   lazily-created 2D context reused across every measurement rather than a hidden cloned DOM
   element per call, so auto-fitting the yardage line costs no extra render pass or layout flash. */
let _measureCanvas = null;
function measureTextWidth(text, font) {
  if (!_measureCanvas) _measureCanvas = document.createElement("canvas");
  const ctx = _measureCanvas.getContext("2d");
  ctx.font = font;
  return ctx.measureText(text).width;
}

/* left-hand "hole data" cluster shared by both hole headers (StrokeHoleCard/BetterBallFocusedHole,
   19 Aug): the big hole number + Par/SI, with the static yardage on its own line beneath both.
   The yardage line auto-fits the row's width above it (19 Aug follow-up, per explicit request —
   the number of digits varies hole to hole, e.g. "393m" vs a much longer yardage in yards, so a
   fixed font size left uneven whitespace on the shorter ones): it measures the row's real
   rendered width via ResizeObserver, measures the yardage text's own natural width at its base
   font sizes via the canvas helper above, and scales the font size by the ratio between the two
   — so the text itself grows/shrinks to run edge-to-edge under the row, not just a fixed-size
   label sitting inside a wider centered box. Label and value scale together (same factor) so the
   value stays visually bigger/bolder than the "Dist" label, just larger or smaller as a pair.
   Scale is clamped to a sane range and biased very slightly down (0.99×) so a font-metric rounding
   difference between the canvas measurement and the real rendered text can't cause it to overflow
   the row's width by a pixel or two. */
function HoleDataCluster({ hole, distanceUnit, unitLabel }) {
  const rowRef = useRef(null);
  const [rowWidth, setRowWidth] = useState(null);
  const rowKey = `${hole.number}-${hole.par}-${hole.strokeIndex}-${distanceUnit}`;
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const measure = () => setRowWidth(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rowKey]);
  const distValue = hole.yardage ? `${displayDistance(hole.yardage, distanceUnit)}${unitLabel}` : null;
  const distLabel = "Dist";
  const DIST_GAP = 4; // px, at scale 1 — an explicit flex gap rather than a trailing space in
  // distLabel, since a trailing space inside a flex-item <span> isn't reliably preserved (it
  // rendered as no gap at all in testing); baked into naturalWidth below so the fit still lands
  // on the row's real width instead of running a few px over once the gap is added back in.
  const scale = useMemo(() => {
    if (!rowWidth || !distValue) return 1;
    const naturalWidth = measureTextWidth(distLabel, `12px ${sans}`) + DIST_GAP + measureTextWidth(distValue, `700 16px ${sans}`);
    if (!naturalWidth) return 1;
    return Math.min(2.2, Math.max(0.55, (rowWidth / naturalWidth) * 0.99));
  }, [rowWidth, distValue]);
  return (
    <div style={{ minWidth: 0 }}>
      <div ref={rowRef} style={{ display: "flex", alignItems: "stretch", gap: 12 }}>
        <div style={{ fontFamily: serif, fontSize: 36, color: C.fairway, lineHeight: 1 }}>{hole.number}</div>
        {/* stretched to the same height as the hole number (16 Aug fix) — Par/SI used to sit on
            its text baseline via alignItems: "baseline", which visually left them floating low
            relative to the big number instead of evenly spanning its height. */}
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", fontFamily: sans, fontSize: 12, color: C.turf, lineHeight: 1.2 }}>
          <div>Par <b style={{ color: C.ink, fontSize: 14 }}>{hole.par}</b></div>
          {hole.strokeIndex ? <div>SI <b style={{ color: C.ink, fontSize: 14 }}>{hole.strokeIndex}</b></div> : null}
        </div>
      </div>
      {distValue ? (
        <div style={{ display: "flex", justifyContent: "center", alignItems: "baseline", marginTop: 3, gap: DIST_GAP * scale, whiteSpace: "nowrap" }}>
          <span style={{ fontFamily: sans, fontSize: 12 * scale, color: C.turf }}>{distLabel}</span>
          <b style={{ fontFamily: sans, fontSize: 16 * scale, color: C.ink }}>{distValue}</b>
        </div>
      ) : null}
    </div>
  );
}

/* single "focused" hole in the per-hole better-ball scoring view — same hole-number/par/stroke
   index/distance header as the stroke-play version, wrapping the existing per-team
   BetterBallHoleCard(s) side by side underneath, plus the same Next/Finish hole button. */
function BetterBallFocusedHole({
  hole, isLast, solo, pA1, pB1, pA2, pB2, team1Ids, team2Ids, bbState, distanceUnit, livePos,
  mePlayerId, mePlayer, course, teeAssign, greenTarget = "back", rangefinderEnabled, onSetGreenTarget, onUpdateTeam1, onUpdateTeam2, onMarkDrive1, onMarkShot1, onMarkDrive2, onMarkShot2, onNext,
  alertTeamKey, alertWho, alertIsDrive, alertRoundIndex,
}) {
  const [showGreenView, setShowGreenView] = useState(false);
  const [showHoleView, setShowHoleView] = useState(false); // 5 Nov — whole-hole pre-shot survey
  const aimGreen = livePos ? greenAimPoint(livePos.lat, livePos.lon, hole, greenTarget) : null;
  const liveYards = aimGreen && livePos ? haversineYards(livePos.lat, livePos.lon, aimGreen.lat, aimGreen.lon) : null;
  const unitLabel = distanceUnit === "m" ? "m" : "y";
  /* computed once here (not per-team-card) since both teams share the same golfer's live position
     and the same green-target point — duplicating the fetch per card would double up on
     OpenTopoData's low daily request quota for an identical result. */
  const rangefinder = useRangefinder(rangefinderEnabled, `${course?.id || "c"}-${hole.number}`, livePos?.lat, livePos?.lon, aimGreen?.lat, aimGreen?.lon, liveYards);
  return (
    <div style={{ padding: 12, background: C.white }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 10, gap: 8, flexWrap: "wrap", rowGap: 8 }}>
        <HoleDataCluster hole={hole} distanceUnit={distanceUnit} unitLabel={unitLabel} />
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", fontFamily: sans, fontSize: 12, color: C.turf, flexShrink: 0 }}>
          {hole.greenPolygon?.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <GreenTargetToggle value={greenTarget} onChange={onSetGreenTarget} width={150} height={42} />
            </div>
          )}
          {liveYards != null && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
              <div style={{ color: C.fairway, fontWeight: 700 }}>📍 {Math.round(displayDistance(liveYards, distanceUnit))}{unitLabel}</div>
              <RangefinderNote playsAsYards={rangefinder.playsAsYards} distanceUnit={distanceUnit} />
            </div>
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 4, flexWrap: "wrap", justifyContent: "flex-end", rowGap: 6 }}>
            {/* 5 Nov — available any time this hole has at least a tee or green point, unlike
               View green (which needs a green point specifically); the whole reason for this
               button is checking bunkers in play before a shot has even been marked. */}
            {(hole.teeLat != null || hole.greenLat != null) && (
              <button style={{ ...btnGhost, fontSize: 13.5, padding: "0 10px", width: 150, height: 42, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setShowHoleView(true)}>🏌 View hole</button>
            )}
            {hole.greenLat != null && (
              <button style={{ ...btnGhost, fontSize: 13.5, padding: "0 10px", width: 150, height: 42, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setShowGreenView(true)}>🎯 View green</button>
            )}
          </div>
        </div>
      </div>

      {showHoleView && (
        <HoleViewModal
          hole={hole}
          fromLat={livePos?.lat ?? hole.teeLat}
          fromLon={livePos?.lon ?? hole.teeLon}
          distanceUnit={distanceUnit}
          onClose={() => setShowHoleView(false)}
        />
      )}

      {showGreenView && (
        <GreenViewModal
          hole={hole}
          fromLat={livePos?.lat ?? hole.teeLat}
          fromLon={livePos?.lon ?? hole.teeLon}
          distanceUnit={distanceUnit}
          onClose={() => setShowGreenView(false)}
        />
      )}

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <BetterBallHoleCard hole={hole} teamKey="team1" teamColor={C.team1} teamLabel={solo ? "Better Ball" : "Team 1"} playerAName={pA1?.name || "A"} playerBName={pB1?.name || "B"}
          playerAId={team1Ids[0]} playerBId={team1Ids[1]}
          state={bbState.team1?.[hole.number]} onUpdate={onUpdateTeam1}
          onMarkDrive={onMarkDrive1} onMarkShot={onMarkShot1}
          livePos={livePos} distanceUnit={distanceUnit} mePlayerId={mePlayerId} meBag={mePlayer?.bag}
          course={course} teeAssign={teeAssign} greenTarget={greenTarget} rangefinderPlaysAsYards={rangefinder.playsAsYards}
          alert={alertTeamKey === "team1" ? { who: alertWho, isDrive: alertIsDrive, roundIndex: alertRoundIndex } : null} />
        {!solo && (
          <BetterBallHoleCard hole={hole} teamKey="team2" teamColor={C.team2} teamLabel="Team 2" playerAName={pA2?.name || "A"} playerBName={pB2?.name || "B"}
            playerAId={team2Ids[0]} playerBId={team2Ids[1]}
            state={bbState.team2?.[hole.number]} onUpdate={onUpdateTeam2}
            onMarkDrive={onMarkDrive2} onMarkShot={onMarkShot2}
            livePos={livePos} distanceUnit={distanceUnit} mePlayerId={mePlayerId} meBag={mePlayer?.bag}
            course={course} teeAssign={teeAssign} greenTarget={greenTarget} rangefinderPlaysAsYards={rangefinder.playsAsYards}
            alert={alertTeamKey === "team2" ? { who: alertWho, isDrive: alertIsDrive, roundIndex: alertRoundIndex } : null} />
        )}
      </div>

      <button style={{ ...btnPrimary, width: "100%", marginTop: 12, boxSizing: "border-box" }} onClick={onNext}>
        {isLast ? "Finish hole →" : "Next hole →"}
      </button>
    </div>
  );
}

/* single "focused" hole in the per-hole stroke-play scoring view — occupies most of the
   screen while active; one compact card per selected player inside it. Direction/putts and
   shot-marking sit side by side as equal-width flex columns so neither overflows the card. */
function StrokeHoleCard({ hole, isLast, players, selected, scores, distanceUnit, livePos, mePlayer, course, teeAssign, greenTarget = "back", rangefinderEnabled, onSetGreenTarget, onScoreField, onMarkDrive, onMarkNextShot, onNext, alertPid, alertIsDrive }) {
  const [puttPickerForPid, setPuttPickerForPid] = useState(null); // 15 Aug — same tap-only picker as Better Ball, applied here too
  const [penaltyTarget, setPenaltyTarget] = useState(null); // null | { pid, kind: "drive" } | { pid, kind: "extra", idx }
  const [showGreenView, setShowGreenView] = useState(false);
  const [showHoleView, setShowHoleView] = useState(false); // 5 Nov — whole-hole pre-shot survey
  /* which shot block is expanded per player (25 Sep, per explicit request: "minimize the
     previous shot once Next Shot is clicked") — keyed by pid, storing the tapped-open block's
     key ("drive" or an extraShots index) together with the shot count at the time it was chosen.
     Read back at render time: if the stored shotCount no longer matches (a new shot got marked
     since), the stored choice is stale and ignored in favor of the latest shot — so adding a
     shot always snaps focus to it, but tapping an earlier block to review/fix it (e.g. a wrong
     club) still works within the same shot count. Avoids needing a hook per player inside the
     selected.map below, which the Rules of Hooks don't allow. */
  const [openShot, setOpenShot] = useState({});
  const aimGreen = livePos ? greenAimPoint(livePos.lat, livePos.lon, hole, greenTarget) : null;
  const liveYards = aimGreen && livePos ? haversineYards(livePos.lat, livePos.lon, aimGreen.lat, aimGreen.lon) : null;
  const rangefinder = useRangefinder(rangefinderEnabled, `${course?.id || "c"}-${hole.number}`, livePos?.lat, livePos?.lon, aimGreen?.lat, aimGreen?.lon, liveYards);
  /* Driver only makes sense as a tee-shot suggestion (16 Aug) — once mePlayer's own drive is
     already marked (or they've already got an extra/approach shot logged) for this hole, this
     header suggestion is for shot 2+, so Driver is dropped from consideration. */
  const meCell = mePlayer ? scores[mePlayer.id]?.[hole.number] : null;
  const meIsTeeShot = !meCell || (meCell.driveYards == null && (meCell.extraShots || []).length === 0);
  const suggestion = liveYards != null && mePlayer?.bag?.length
    ? formatClubSuggestion(suggestClub(mePlayer.bag, liveYards, { excludeDriver: !meIsTeeShot }), { abbreviate: true })
    : null;
  const unitLabel = distanceUnit === "m" ? "m" : "y";
  /* the header distance above reflects the course's first/default tee; when a player is
     assigned a different tee box (13 Aug tee-color feature) their own tee's yardage — which can
     differ meaningfully — is shown under their name instead of repeating the shared header */
  const courseTees = course ? getCourseTees(course) : [];
  const defaultTeeId = courseTees[0]?.id;

  /* Penalty strokes (15 Aug) auto-adjust the manually-typed gross score by ±1 the moment a
     penalty is added/removed on a shot — switching between penalty TYPES on an already-penalized
     shot doesn't change the count again, only the none<->something transition does. This mirrors
     the "auto-add a stroke" behavior the user asked for, so nobody has to remember to bump gross
     themselves; gross remains the editable source of truth afterward, same as always. */
  function applyStrokePenalty(pid, target, newType) {
    const cell = scores[pid]?.[hole.number] || {};
    const extraShots = cell.extraShots || [];
    const wasSet = target.kind === "drive" ? !!cell.drivePenalty : !!extraShots[target.idx]?.penalty;
    const willBeSet = !!newType;
    if (target.kind === "drive") {
      onScoreField(pid, hole.number, "drivePenalty", newType);
    } else {
      const next = [...extraShots];
      next[target.idx] = { ...next[target.idx], penalty: newType };
      onScoreField(pid, hole.number, "extraShots", next);
    }
    if (wasSet !== willBeSet) {
      const currentGross = cell.gross === "" || cell.gross == null ? 0 : Number(cell.gross);
      const delta = willBeSet ? 1 : -1;
      onScoreField(pid, hole.number, "gross", String(Math.max(0, currentGross + delta)));
    }
    setPenaltyTarget(null);
  }

  return (
    <div style={{ padding: 12, background: C.white }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 10, gap: 8 }}>
        <HoleDataCluster hole={hole} distanceUnit={distanceUnit} unitLabel={unitLabel} />
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", fontFamily: sans, fontSize: 12, color: C.turf, flexShrink: 0 }}>
          {hole.greenPolygon?.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <GreenTargetToggle value={greenTarget} onChange={onSetGreenTarget} width={150} height={42} />
            </div>
          )}
          {liveYards != null && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
              <div style={{ color: C.fairway, fontWeight: 700 }}>📍 {Math.round(displayDistance(liveYards, distanceUnit))}{unitLabel}</div>
              <RangefinderNote playsAsYards={rangefinder.playsAsYards} distanceUnit={distanceUnit} />
            </div>
          )}
        </div>
      </div>

      {/* club suggestion + View green — own full-width row, left-aligned (25 Sep, per explicit
          report: "the club suggestion... is getting lost on the right between those metrics"
          and "the bag icon... is taking away from the esthetics"). Moved out of the cramped
          right-aligned metrics column above so it reads clearly, and swapped the 🎒 emoji for
          the user-supplied circular bag-badge SVG (public/golf-bag.svg, served at the site
          root same as favicon.svg). View green keeps its old size/position, just now sharing
          this row instead of stacking under the suggestion. */}
      {(suggestion || hole.teeLat != null || hole.greenLat != null) && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, gap: 8, flexWrap: "wrap", rowGap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            {suggestion && (
              <>
                <img src="/golf-bag.svg" alt="" width={44} height={44} style={{ flexShrink: 0 }} />
                <span style={{ fontFamily: sans, fontSize: 19, fontWeight: 700, color: C.ink }}>{suggestion}</span>
              </>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            {/* 5 Nov — available any time this hole has at least a tee or green point, unlike
               View green (which needs a green point specifically); the whole reason for this
               button is checking bunkers in play before a shot has even been marked. */}
            {(hole.teeLat != null || hole.greenLat != null) && (
              <button style={{ ...btnGhost, fontSize: 13.5, padding: "0 10px", width: 150, height: 42, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setShowHoleView(true)}>🏌 View hole</button>
            )}
            {hole.greenLat != null && (
              <button style={{ ...btnGhost, fontSize: 13.5, padding: "0 10px", width: 150, height: 42, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setShowGreenView(true)}>🎯 View green</button>
            )}
          </div>
        </div>
      )}

      {showHoleView && (
        <HoleViewModal
          hole={hole}
          fromLat={livePos?.lat ?? hole.teeLat}
          fromLon={livePos?.lon ?? hole.teeLon}
          distanceUnit={distanceUnit}
          onClose={() => setShowHoleView(false)}
        />
      )}

      {showGreenView && (
        <GreenViewModal
          hole={hole}
          fromLat={livePos?.lat ?? hole.teeLat}
          fromLon={livePos?.lon ?? hole.teeLon}
          distanceUnit={distanceUnit}
          onClose={() => setShowGreenView(false)}
        />
      )}

      <div style={{ display: "grid", gap: 10 }}>
        {selected.map((pid) => {
          const cell = scores[pid]?.[hole.number] || {};
          const player = players.find((p) => p.id === pid);
          const extraShots = cell.extraShots || [];
          const playerTeeId = teeAssign?.[pid] || defaultTeeId;
          const playerTee = courseTees.find((t) => t.id === playerTeeId);
          const playerTeeHole = course ? getTeeHole(course, playerTeeId, hole.number) : null;
          const showPlayerTee = playerTee && playerTeeId !== defaultTeeId;
          /* accordion state (25 Sep, per explicit request: "minimize the previous shot, once
             the Next Shot is clicked") — see the openShot comment above for the staleness rule.
             latestKey is "drive" until a drive is marked (nothing to collapse yet) or once
             recorded, whichever shot was added most recently. */
          const shotCount = (cell.driveLat != null ? 1 : 0) + extraShots.length;
          const latestKey = extraShots.length > 0 ? extraShots.length - 1 : "drive";
          const storedOpen = openShot[pid];
          const openKey = storedOpen && storedOpen.shotCount === shotCount ? storedOpen.key : latestKey;
          const openShotBlock = (key) => setOpenShot((prev) => ({ ...prev, [pid]: { key, shotCount } }));
          return (
            <div key={pid} style={{ border: `1px solid ${C.line}`, borderRadius: 6, padding: 10, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6, gap: 8 }}>
                <div style={{ minWidth: 0, overflow: "hidden" }}>
                  <div style={{ fontFamily: sans, fontSize: 13, fontWeight: 700, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{player?.name}</div>
                  {showPlayerTee && (
                    <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 2 }}>
                      <span style={{ width: 7, height: 7, borderRadius: "50%", display: "inline-block", background: playerTee.color, border: `1px solid ${C.line}`, flexShrink: 0 }} />
                      <span style={{ fontFamily: sans, fontSize: 10, color: C.turf }}>
                        {playerTee.name}{playerTeeHole?.yardage ? ` · ${displayDistance(playerTeeHole.yardage, distanceUnit)}${unitLabel}` : ""}
                      </span>
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  <input
                    type="number"
                    style={{ width: 52, padding: "9px 6px", fontFamily: mono, fontSize: 17, border: `1px solid ${C.line}`, borderRadius: 5, boxSizing: "border-box" }}
                    value={cell.gross ?? ""}
                    onChange={(e) => onScoreField(pid, hole.number, "gross", e.target.value)}
                  />
                  <ScoreBadge gross={cell.gross} par={hole.par} />
                </div>
              </div>
              {/* Each shot (drive, then S2/S3/…) is now its own bordered block (25 Sep, per
                  explicit report: "the penalty buttons are still resizing all over the place" +
                  "block/table each shot so it is visually easier to differentiate" +
                  "S2: 2m to become a heading"). Every control inside a block is full-width, so
                  the penalty button in particular is finally sized identically everywhere —
                  its old size came entirely from being crammed into an inline row alongside a
                  club select; that row is gone. Direction (ShapeSelector) is now recorded per
                  shot too, not just on the drive, per the explicit follow-up ask — stored the
                  same way club already was, on the shot's own object. */}
              {hole.teeLat != null && (openKey === "drive" ? (
                <div style={{ border: `1px solid ${C.line}`, borderRadius: 6, padding: 8, background: C.paper }}>
                  <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, fontFamily: sans }}>Drive</span>
                    {cell.driveYards != null && (
                      <span style={{ fontSize: 13, fontWeight: 700, color: C.fairway, fontFamily: sans }}>{Math.round(displayDistance(cell.driveYards, distanceUnit))}{unitLabel}</span>
                    )}
                  </div>
                  <ShapeSelector par={hole.par} value={cell.shape} onChange={(v) => onScoreField(pid, hole.number, "shape", v)} />
                  <div style={{ position: "relative", marginTop: 8 }}>
                    <button style={{ ...btnGhost, fontSize: 12.5, padding: "10px 8px", width: "100%", boxSizing: "border-box" }} onClick={() => onMarkDrive(pid)}>
                      {cell.driveYards ? `📍 ${Math.round(displayDistance(cell.driveYards, distanceUnit))}${unitLabel}` : "📍 Mark drive"}
                    </button>
                    {alertPid === pid && alertIsDrive && <ShotAlertBadge />}
                  </div>
                  <select
                    style={{ ...inputStyle, width: "100%", boxSizing: "border-box", padding: "9px 6px", fontSize: 13, marginTop: 6 }}
                    value={cell.club || ""}
                    onChange={(e) => onScoreField(pid, hole.number, "club", e.target.value || null)}
                  >
                    <option value="">Club —</option>
                    {CLUBS.map((c) => <option key={c} value={c}>{CLUB_ABBREV[c] || c}</option>)}
                  </select>
                  {/* drive penalty — not gated on hole.teeLat like the GPS-driven controls above,
                      since tagging a penalty doesn't need a marked distance (15 Aug) */}
                  <div style={{ marginTop: 6 }}>
                    <PenaltyBadgeButton
                      value={cell.drivePenalty}
                      label="+ Penalty (drive)"
                      onClick={() => setPenaltyTarget({ pid, kind: "drive" })}
                    />
                  </div>
                </div>
              ) : (
                /* collapsed — the drive has already been marked and a later shot is now
                   focused; tapping this compact summary row re-expands it for review/editing
                   (25 Sep, per explicit request to minimize the previous shot once Next Shot
                   is clicked) */
                <button
                  onClick={() => openShotBlock("drive")}
                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", boxSizing: "border-box", border: `1px solid ${C.line}`, borderRadius: 6, padding: "8px 10px", background: C.paper, cursor: "pointer", textAlign: "left" }}
                >
                  <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, fontFamily: sans }}>Drive</span>
                  <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    {cell.club && <span style={{ fontSize: 11, color: C.turf, fontFamily: sans, whiteSpace: "nowrap" }}>{CLUB_ABBREV[cell.club] || cell.club}</span>}
                    {cell.drivePenalty && <span style={{ fontSize: 11, color: C.flag, fontFamily: sans, fontWeight: 700 }}>⚠ {cell.drivePenalty}</span>}
                    {cell.driveYards != null && <span style={{ fontSize: 13, fontWeight: 700, color: C.fairway, fontFamily: sans, whiteSpace: "nowrap" }}>{Math.round(displayDistance(cell.driveYards, distanceUnit))}{unitLabel}</span>}
                  </span>
                </button>
              ))}

              {hole.teeLat != null && extraShots.map((es, i) => (
                <div key={i} style={{ marginTop: 8 }}>
                  {openKey === i ? (
                    <div style={{ border: `1px solid ${C.line}`, borderRadius: 6, padding: 8, background: C.paper }}>
                      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 6 }}>
                        <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, fontFamily: sans }}>S{i + 2}</span>
                        <span style={{ fontSize: 13, fontWeight: 700, color: C.fairway, fontFamily: sans }}>{es.yards != null ? `${Math.round(displayDistance(es.yards, distanceUnit))}${unitLabel}` : "—"}</span>
                      </div>
                      <ShapeSelector
                        par={hole.par}
                        value={es.shape}
                        onChange={(v) => {
                          const next = [...extraShots];
                          next[i] = { ...next[i], shape: v };
                          onScoreField(pid, hole.number, "extraShots", next);
                        }}
                      />
                      <select
                        style={{ ...inputStyle, width: "100%", boxSizing: "border-box", padding: "9px 6px", fontSize: 13, marginTop: 8 }}
                        value={es.club || ""}
                        onChange={(e) => {
                          const next = [...extraShots];
                          next[i] = { ...next[i], club: e.target.value || null };
                          onScoreField(pid, hole.number, "extraShots", next);
                        }}
                      >
                        <option value="">Club —</option>
                        {CLUBS.map((c) => <option key={c} value={c}>{CLUB_ABBREV[c] || c}</option>)}
                      </select>
                      <div style={{ marginTop: 6 }}>
                        <PenaltyBadgeButton
                          value={es.penalty}
                          label={`+ Penalty (S${i + 2})`}
                          onClick={() => setPenaltyTarget({ pid, kind: "extra", idx: i })}
                        />
                      </div>
                    </div>
                  ) : (
                    <button
                      onClick={() => openShotBlock(i)}
                      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", boxSizing: "border-box", border: `1px solid ${C.line}`, borderRadius: 6, padding: "8px 10px", background: C.paper, cursor: "pointer", textAlign: "left" }}
                    >
                      <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, fontFamily: sans }}>S{i + 2}</span>
                      <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        {es.club && <span style={{ fontSize: 11, color: C.turf, fontFamily: sans, whiteSpace: "nowrap" }}>{CLUB_ABBREV[es.club] || es.club}</span>}
                        {es.penalty && <span style={{ fontSize: 11, color: C.flag, fontFamily: sans, fontWeight: 700 }}>⚠ {es.penalty}</span>}
                        <span style={{ fontSize: 13, fontWeight: 700, color: C.fairway, fontFamily: sans, whiteSpace: "nowrap" }}>{es.yards != null ? `${Math.round(displayDistance(es.yards, distanceUnit))}${unitLabel}` : "—"}</span>
                      </span>
                    </button>
                  )}
                </div>
              ))}

              {/* gated on the drive already being marked (25 Sep, per explicit report: "if I
                  click +Next shot it prompts me to mark my position at that point as well" —
                  i.e. it looked like a redundant duplicate of Mark drive). Mark drive records
                  shot 1's own distance/club fields; +Next shot records shot 2 onward into
                  extraShots, anchored from the drive (or, previously, straight from the tee
                  if no drive existed yet — which silently mislabeled that first shot "S2"
                  instead of ever using the drive fields). Hiding it until there's a drive to
                  anchor from removes the apparent redundancy and that mislabeling. Styled gold
                  (25 Sep, per explicit request to use the palette's yellow/gold tone here) so
                  the primary "what's next" action stands out from the ghost-styled shot
                  controls above it. */}
              {hole.teeLat != null && cell.driveLat != null && (
                <div style={{ position: "relative", marginTop: 8 }}>
                  <button
                    style={{ ...btnGhost, fontSize: 12.5, padding: "10px 8px", width: "100%", boxSizing: "border-box", background: C.gold, borderColor: C.gold, color: C.ink, fontWeight: 700 }}
                    onClick={() => onMarkNextShot(pid)}
                  >
                    + Next shot
                  </button>
                  {alertPid === pid && !alertIsDrive && <ShotAlertBadge />}
                </div>
              )}

              {/* Putts — kept below the shot blocks (25 Sep, per explicit request: "keep the
                  Number of Putts below the shots, as we wouldn't want to have to scroll up when
                  getting to the green" — reversing the above-the-blocks placement from the
                  initial per-shot-block redesign). */}
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                <span style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, fontFamily: sans }}>Putts</span>
                <button
                  onClick={() => setPuttPickerForPid(pid)}
                  style={{ width: 48, height: 40, padding: 0, fontFamily: mono, fontSize: 15, fontWeight: 700, border: `1px solid ${C.line}`, borderRadius: 5, boxSizing: "border-box", background: C.white, color: C.ink, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                >
                  {cell.putts !== "" && cell.putts != null ? cell.putts : "—"}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {puttPickerForPid && (
        <PuttPickerModal
          title={`${players.find((p) => p.id === puttPickerForPid)?.name || "Player"} — putts on hole ${hole.number}`}
          onSelect={(n) => {
            /* putts now auto-add to gross too (25 Sep, per explicit report: "the putts are now
               not adding to the total shots when I move on to the next hole" — Round D's
               auto-count only covered Mark drive/+Next shot/penalties, missing the putts picker,
               so a round scored purely by tapping buttons under-counted by however many putts
               were taken). Same ±delta pattern as applyStrokePenalty: compares against whatever
               putts value was there before (0 if never set) so correcting an already-entered
               putt count adjusts gross by the difference instead of double-counting. */
            const cell = scores[puttPickerForPid]?.[hole.number] || {};
            const oldPutts = cell.putts !== "" && cell.putts != null ? Number(cell.putts) : 0;
            const delta = n - oldPutts;
            if (delta !== 0) {
              const currentGross = cell.gross === "" || cell.gross == null ? 0 : Number(cell.gross);
              onScoreField(puttPickerForPid, hole.number, "gross", String(Math.max(0, currentGross + delta)));
            }
            onScoreField(puttPickerForPid, hole.number, "putts", String(n));
            setPuttPickerForPid(null);
          }}
          onClose={() => setPuttPickerForPid(null)}
        />
      )}
      {penaltyTarget && (() => {
        const cell = scores[penaltyTarget.pid]?.[hole.number] || {};
        const currentValue = penaltyTarget.kind === "drive" ? cell.drivePenalty : (cell.extraShots || [])[penaltyTarget.idx]?.penalty;
        const playerName = players.find((p) => p.id === penaltyTarget.pid)?.name || "Player";
        const shotLabel = penaltyTarget.kind === "drive" ? "drive" : `shot ${penaltyTarget.idx + 2}`;
        return (
          <PenaltyPickerModal
            title={`${playerName} — penalty on ${shotLabel}, hole ${hole.number}`}
            value={currentValue}
            onSelect={(type) => applyStrokePenalty(penaltyTarget.pid, penaltyTarget, type)}
            onClose={() => setPenaltyTarget(null)}
          />
        );
      })()}

      <button style={{ ...btnPrimary, width: "100%", marginTop: 12, boxSizing: "border-box" }} onClick={onNext}>
        {isLast ? "Finish hole →" : "Next hole →"}
      </button>
    </div>
  );
}

/* ================= PLAY TAB ================= */
function PlayTab({ courses, players, setPlayers, rounds, setRounds, distanceUnit, mePlayerId, voiceWakeWord, onActiveRoundChange, authTokenRef, myUserId }) {
  /* resume an in-progress round after an accidental tab/app close — read once at mount */
  const [savedRound] = useState(() => loadKey(ACTIVE_ROUND_KEY, null));
  const [step, setStep] = useState(savedRound ? "scoring" : "setup");
  const [format, setFormat] = useState(savedRound?.format || "stroke");
  const [courseId, setCourseId] = useState(savedRound?.courseId || courses[0]?.id || "");
  const [selected, setSelected] = useState(savedRound?.selected || []);
  const [overrides, setOverrides] = useState(savedRound?.overrides || {});
  const [scores, setScores] = useState(savedRound?.scores || {});
  const [teamAssign, setTeamAssign] = useState(savedRound?.teamAssign || {});
  /* which tee-color set (from course.tees) each selected player is playing from — 13 Aug tee-box
     feature. Keyed by player id, value is a tee id (see getCourseTees/getTeeHole). Defaulted to
     the course's first tee as each player is selected (see togglePlayer); reset whenever the
     course itself changes, since tee ids are course-specific and stale ids would silently fall
     back to tees[0] anyway via teeIdFor() — resetting avoids carrying a same-shaped-but-wrong id
     across courses. */
  const [teeAssign, setTeeAssign] = useState(savedRound?.teeAssign || {});
  /* front/back-of-green toggle, 14 Aug — one shared value for the whole round (not remembered
     separately per hole, per the user's explicit answer) but changeable "at any given time" from
     wherever a live green distance is shown (StrokeHoleCard/BetterBallFocusedHole header,
     DriveMapModal) — see greenAimPoint/GreenTargetToggle. Defaults to "back", matching the
     back-edge feature's original (pre-toggle) behavior. */
  const [greenTarget, setGreenTarget] = useState(savedRound?.greenTarget || "back");
  /* rangefinder (16 Aug) — opt-in per round, chosen on the setup screen (see the "🎯 Rangefinder"
     toggle below). savedRound's own value takes priority when resuming an in-progress round;
     otherwise defaults to whatever was chosen last time (remembered in its own small localStorage
     key, "golf:rangefinderDefault" — read once at mount, same pattern as savedRound itself), so a
     player who wants it every round doesn't have to re-enable it each time, without this being a
     full app-wide setting threaded through App() like distanceUnit/voiceWakeWord. */
  const [rangefinderEnabled, setRangefinderEnabledState] = useState(
    savedRound?.rangefinderEnabled ?? loadKey("golf:rangefinderDefault", false)
  );
  const setRangefinderEnabled = useCallback((v) => {
    setRangefinderEnabledState(v);
    saveKey("golf:rangefinderDefault", v);
  }, []);
  const [bbState, setBbState] = useState(savedRound?.bbState || { team1: {}, team2: {} });
  const [startHole, setStartHole] = useState(savedRound?.startHole || 1);
  const [activeIdx, setActiveIdx] = useState(savedRound?.activeIdx ?? 0);
  const [driveModal, setDriveModal] = useState(null);
  /* Shared rounds (15/16 Dec) — v1 scope: stroke play only (see ROUNDS_API_BASE above). `sharedRound`
     is the latest known state from the server ({id, joinCode, courseName, holeCount, status,
     createdByUserId, players: [{userId, displayName, holes, updatedAt}]}), or null when this round
     isn't shared at all (the normal case, unchanged). Restored from the persisted round bundle
     (see the save/resume effects below) so a shared round survives an accidental tab close exactly
     like everything else about an in-progress round already does. */
  const [sharedRound, setSharedRound] = useState(savedRound?.sharedRound || null);
  const [sharedRoundBusy, setSharedRoundBusy] = useState(false);
  const [sharedRoundError, setSharedRoundError] = useState("");
  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceMsg, setVoiceMsg] = useState("");
  /* recognizer-level errors (mic blocked, Brave's broken backend, etc.) are tracked separately
     from voiceMsg — per the user's 13 Aug request, these no longer show as inline text under
     the button; instead the button greys out with a warning badge and this text surfaces in a
     tap-to-open popup (see VoiceCaddyButton) instead of always-visible text competing for the
     same small footprint as the wind panel next to it. */
  const [voiceError, setVoiceError] = useState("");
  /* same treatment, 13 Aug, for "heard the wake word but didn't recognize what followed" —
     also moved out of the always-visible voiceMsg line into the badge+popup pattern, with
     "Try again"/"Dismiss" actions instead of error's "Turn off"/"Dismiss" (see VoiceCaddyButton).
     Mutually exclusive with voiceError in practice — handleVoiceCommand clears whichever one
     isn't relevant to the current event before setting the other. */
  const [voiceUnmatched, setVoiceUnmatched] = useState("");
  const [resumedNotice, setResumedNotice] = useState(!!savedRound);

  /* clear stale trouble state as soon as voice caddy is turned off (manually, or via a popup's
     "Turn off"/dismiss action) — next time it's turned on it starts clean rather than showing a
     greyed-out/badged button before anything has actually happened this session. */
  useEffect(() => { if (!voiceOn) { setVoiceError(""); setVoiceUnmatched(""); } }, [voiceOn]);

  const course = courses.find((c) => c.id === courseId);
  const livePos = useLivePosition(step === "scoring");
  const mePlayer = players.find((p) => p.id === mePlayerId);

  /* resolve a player's assigned tee id, falling back to the course's first tee if unset (e.g.
     a player selected before teeAssign existed, or a stale id from a since-changed course) */
  function teeIdFor(pid) { return teeAssign[pid] || getCourseTees(course)[0]?.id; }

  /* tee ids are course-specific — if the chosen course changes mid-setup, drop any assignments
     so nobody's silently left pointing at another course's tee id. Guarded against firing on
     mount (which would wipe a resumed round's teeAssign before it's ever read). */
  const prevCourseIdRef = useRef(courseId);
  useEffect(() => {
    if (prevCourseIdRef.current !== courseId) {
      setTeeAssign({});
      prevCourseIdRef.current = courseId;
    }
  }, [courseId]);

  /* wind indicator: prefer the course's own stored coordinates (stable — doesn't refetch as
     the golfer walks the course); if the course has none, lock onto the first GPS fix of the
     round instead of re-resolving on every position update (wind doesn't need to track you
     hole to hole, and refetching on every GPS tick would hammer the API for no benefit). */
  const firstLivePosRef = useRef(null);
  useEffect(() => { if (!firstLivePosRef.current && livePos) firstLivePosRef.current = livePos; }, [livePos]);
  const windPos = course?.lat != null && course?.lon != null ? { lat: course.lat, lon: course.lon } : firstLivePosRef.current;
  const wind = useWindData(windPos?.lat, windPos?.lon, distanceUnit === "m" ? "kmh" : "mph");
  const compass = useCompassHeading(step === "scoring");

  /* per-hole scoring view (both formats): holes reordered to start from the chosen tee, one
     hole "active" (fully visible) at a time; holes before activeIdx have been stepped past and
     render collapsed */
  const playOrder = useMemo(() => (course ? playOrderHoles(course.holes, startHole) : []), [course, startHole]);
  const roundComplete = activeIdx >= playOrder.length;
  const activeHole = !roundComplete ? playOrder[activeIdx] : null;

  useEffect(() => {
    if (!courseId && courses.length) setCourseId(courses[0].id);
  }, [courses]);

  /* if the resumed round's course was deleted since, there's nothing sensible to score against */
  useEffect(() => {
    if (step === "scoring" && !course && courses.length) {
      setStep("setup");
      saveKey(ACTIVE_ROUND_KEY, null);
    }
  }, [step, course, courses]);

  /* persist the in-progress round on every change, so closing the tab/app mid-round doesn't
     lose it — only while actively scoring; the setup screen and finished rounds don't persist */
  useEffect(() => {
    if (step !== "scoring") return;
    saveKey(ACTIVE_ROUND_KEY, { format, courseId, selected, overrides, scores, teamAssign, teeAssign, bbState, startHole, activeIdx, greenTarget, rangefinderEnabled, sharedRound });
  }, [step, format, courseId, selected, overrides, scores, teamAssign, teeAssign, bbState, startHole, activeIdx, greenTarget, rangefinderEnabled, sharedRound]);

  /* tells App() whether a round is actively being scored right now, plus enough to render the
     ribbon's compact header (course name / format) and let its hamburger menu's "Back to
     setup" item reach this round's abandonRound() — see the ribbon-collapse feature in App(). */
  useEffect(() => {
    if (step === "scoring" && course) {
      onActiveRoundChange({
        courseName: course.name,
        formatLabel: format === "betterball" ? "Better Ball" : "Stroke Play",
        onBack: abandonRound,
      });
    } else {
      onActiveRoundChange(null);
    }
    return () => onActiveRoundChange(null);
  }, [step, course, format]);

  /* ---- shared rounds (v1, stroke play only) ----
     These talk to the brand-new linksman-rounds-api backend (separate folder + separate
     database on the same host, see ROUNDS_API_BASE/sharedRoundFetch above). They reuse the
     existing login token (authTokenRef) rather than any new auth system. `sharedRound` here
     is just the latest known server state; it's polled, never computed locally. */
  async function createSharedRound() {
    if (!course) return;
    setSharedRoundBusy(true);
    setSharedRoundError("");
    try {
      const me = players.find((p) => p.id === mePlayerId);
      const displayName = me?.name || "Me";
      const data = await sharedRoundFetch("create-round.php", authTokenRef.current, {
        courseName: course.name,
        holeCount: course.holes.length,
        displayName,
        format: "stroke",
      });
      setSharedRound(data);
    } catch (e) {
      setSharedRoundError(e.message || "Couldn't start a shared round.");
    } finally {
      setSharedRoundBusy(false);
    }
  }

  async function joinSharedRound() {
    const code = joinCodeInput.trim();
    if (!code) return;
    setSharedRoundBusy(true);
    setSharedRoundError("");
    try {
      const me = players.find((p) => p.id === mePlayerId);
      const displayName = me?.name || "Me";
      const data = await sharedRoundFetch("join-round.php", authTokenRef.current, {
        joinCode: code,
        displayName,
      });
      setSharedRound(data);
      // adopt the shared round's own course/hole-count if we have a matching course locally,
      // otherwise leave courseId as-is — joining a round doesn't force a course switch here.
    } catch (e) {
      setSharedRoundError(e.message || "Couldn't join that round.");
    } finally {
      setSharedRoundBusy(false);
    }
  }

  function clearSharedRound() {
    setSharedRound(null);
    setSharedRoundError("");
    setJoinCodeInput("");
  }

  // poll every ~7s while a shared round is active and we're actively scoring — this is the
  // whole "sync" mechanism (plain HTTP polling, per the user's explicit choice over WebSockets).
  useEffect(() => {
    if (!(step === "scoring" && sharedRound && sharedRound.status === "active")) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const data = await sharedRoundFetch(`get-round.php?id=${sharedRound.id}`, authTokenRef.current);
        if (!cancelled) setSharedRound(data);
      } catch {
        // transient network hiccups shouldn't nuke local scoring state — just skip this tick
      }
    };
    const id = setInterval(poll, 7000);
    return () => { cancelled = true; clearInterval(id); };
  }, [step, sharedRound?.id, sharedRound?.status]);

  // push just-completed hole data for "me" only — each device writes only its own row
  // (see update-round.php: scoped by caller's own user_id, so cross-player write races
  // can't happen by construction).
  function pushSharedHole() {
    if (!sharedRound || sharedRound.status !== "active" || !mePlayerId) return;
    const holes = {};
    course.holes.forEach((h) => {
      const cell = scores[mePlayerId]?.[h.number];
      if (cell && cell.gross !== undefined && cell.gross !== "") {
        holes[h.number] = { gross: cell.gross, net: null, putts: cell.putts ?? null };
      }
    });
    sharedRoundFetch("update-round.php", authTokenRef.current, { id: sharedRound.id, holes })
      .then((data) => setSharedRound(data))
      .catch(() => {});
  }

  function togglePlayer(id) {
    if (selected.includes(id)) {
      setSelected(selected.filter((s) => s !== id));
      const next = { ...teamAssign }; delete next[id]; setTeamAssign(next);
      const nextTee = { ...teeAssign }; delete nextTee[id]; setTeeAssign(nextTee);
    } else if (selected.length < 4) {
      setSelected([...selected, id]);
      setTeeAssign({ ...teeAssign, [id]: getCourseTees(course)[0]?.id });
    }
  }
  function setTeam(pid, team) { setTeamAssign({ ...teamAssign, [pid]: team }); }
  function setPlayerTee(pid, teeId) { setTeeAssign({ ...teeAssign, [pid]: teeId }); }

  const isTwoBall = selected.length === 2;
  const isFourBall = selected.length === 4;
  const team1Ids = format === "betterball" && isTwoBall ? selected : selected.filter((pid) => teamAssign[pid] === 1);
  const team2Ids = format === "betterball" && isTwoBall ? [] : selected.filter((pid) => teamAssign[pid] === 2);
  const teamsReady =
    format !== "betterball" ? true
    : isTwoBall ? true
    : isFourBall ? team1Ids.length === 2 && team2Ids.length === 2
    : false;

  function beginRound() {
    if (!course) return;
    if (sharedRound) {
      // a shared round only scores "me" on this device — everyone else scores themselves on
      // their own device and their data arrives via polling, not via this local `selected` list.
      if (!mePlayerId) {
        setSharedRoundError('Set your "me" player (Settings) before starting a shared round.');
        return;
      }
      setSelected([mePlayerId]);
      setScores({ [mePlayerId]: {} });
      setActiveIdx(0);
      setStep("scoring");
      return;
    }
    if (format === "stroke") {
      const init = {};
      selected.forEach((pid) => { init[pid] = {}; });
      setScores(init);
    } else {
      setBbState({ team1: {}, team2: {} });
    }
    setActiveIdx(0);
    setStep("scoring");
  }

  function setScoreField(pid, holeNum, field, val) {
    setScores((prev) => ({
      ...prev,
      [pid]: { ...prev[pid], [holeNum]: { ...(prev[pid]?.[holeNum] || {}), [field]: val } },
    }));
  }

  function patchBBClub(teamKey, holeNumber, who, club) {
    setBbState((prev) => {
      const s = prev[teamKey]?.[holeNumber] || defaultBBHole();
      const rounds = [...s.rounds];
      const lastIdx = rounds.length - 1;
      rounds[lastIdx] = { ...rounds[lastIdx], [who === "A" ? "clubA" : "clubB"]: club };
      return { ...prev, [teamKey]: { ...prev[teamKey], [holeNumber]: { ...s, rounds } } };
    });
  }

  /* --- shot recording: always reads/writes via the functional setState form so these stay
     correct even when called from the voice-caddy callback below, whose own closure is only
     ever created once (see the refs a little further down) --- */
  /* greenTarget is an explicit param (not read from the enclosing closure) on all four record*
     functions below, same reasoning as hole/pos already being explicit params: handleVoiceCommand
     is a useCallback frozen on first render, so any call it makes to these functions must pass
     freshly-read values in — including greenTargetRef.current (see the voice-caddy call sites
     below) rather than relying on the component's current-render `greenTarget` state, which that
     particular closure would otherwise never see update. Every other caller (defined fresh each
     render, e.g. markDriveForStroke/markDriveForBB) just passes the live `greenTarget` state. */
  function recordStrokeDrive(pid, hole, pos, greenTarget = "back") {
    let result = null;
    setScores((prev) => {
      const cell = prev[pid]?.[hole.number] || {};
      // auto-count strokes (25 Sep, per explicit report: "it does not seem to auto count the
      // shots... Shots should be auto filled based on the button presses") — marking a shot bumps
      // gross by 1, same ±1-delta pattern StrokeHoleCard's applyStrokePenalty already uses for
      // penalty strokes, so the two stack correctly (a penalized drive = 1 for the drive + 1 for
      // the penalty). Only counted the FIRST time the drive is marked — re-tapping "Mark drive"
      // to correct/adjust an already-marked position is not a new stroke.
      const wasAlreadyMarked = cell.driveLat != null;
      const anchor = hole.teeLat != null ? { lat: hole.teeLat, lon: hole.teeLon } : null;
      const yards = anchor ? haversineYards(anchor.lat, anchor.lon, pos.lat, pos.lon) : null;
      const aimGreen = greenAimPoint(pos.lat, pos.lon, hole, greenTarget);
      const remaining = aimGreen ? haversineYards(pos.lat, pos.lon, aimGreen.lat, aimGreen.lon) : null;
      result = { label: "Drive", yards, remaining };
      const nextCell = { ...cell, driveYards: yards != null ? Math.round(yards) : null, driveLat: pos.lat, driveLon: pos.lon };
      if (!wasAlreadyMarked) {
        const currentGross = cell.gross === "" || cell.gross == null ? 0 : Number(cell.gross);
        nextCell.gross = String(currentGross + 1);
      }
      return { ...prev, [pid]: { ...prev[pid], [hole.number]: nextCell } };
    });
    return result;
  }
  function recordStrokeNextShot(pid, hole, pos, greenTarget = "back") {
    let result = null;
    setScores((prev) => {
      const cell = prev[pid]?.[hole.number] || {};
      const extra = cell.extraShots || [];
      const prevPt = extra.length
        ? { lat: extra[extra.length - 1].lat, lon: extra[extra.length - 1].lon }
        : cell.driveLat != null
        ? { lat: cell.driveLat, lon: cell.driveLon }
        : hole.teeLat != null
        ? { lat: hole.teeLat, lon: hole.teeLon }
        : null;
      const yards = prevPt ? haversineYards(prevPt.lat, prevPt.lon, pos.lat, pos.lon) : null;
      const aimGreen = greenAimPoint(pos.lat, pos.lon, hole, greenTarget);
      const remaining = aimGreen ? haversineYards(pos.lat, pos.lon, aimGreen.lat, aimGreen.lon) : null;
      result = { label: `Shot ${extra.length + 2}`, yards, remaining };
      const nextExtra = [...extra, { yards: yards != null ? Math.round(yards) : null, lat: pos.lat, lon: pos.lon, club: null }];
      // +Next shot always records a genuinely new shot (there's no re-mark/adjust action for an
      // already-recorded extra shot, unlike the drive above), so this always counts — same
      // ±1-delta auto-count as recordStrokeDrive.
      const currentGross = cell.gross === "" || cell.gross == null ? 0 : Number(cell.gross);
      return { ...prev, [pid]: { ...prev[pid], [hole.number]: { ...cell, extraShots: nextExtra, gross: String(currentGross + 1) } } };
    });
    return result;
  }
  function recordBBDrive(teamKey, who, hole, pos, greenTarget = "back") {
    let result = null;
    setBbState((prev) => {
      const s = prev[teamKey]?.[hole.number] || defaultBBHole();
      const rounds = [...s.rounds];
      const driveLatField = who === "A" ? "driveLatA" : "driveLatB";
      const driveLonField = who === "A" ? "driveLonA" : "driveLonB";
      const driveYardsField = who === "A" ? "driveYardsA" : "driveYardsB";
      const anchor = hole.teeLat != null ? { lat: hole.teeLat, lon: hole.teeLon } : null;
      const yards = anchor ? haversineYards(anchor.lat, anchor.lon, pos.lat, pos.lon) : null;
      const aimGreen = greenAimPoint(pos.lat, pos.lon, hole, greenTarget);
      const remaining = aimGreen ? haversineYards(pos.lat, pos.lon, aimGreen.lat, aimGreen.lon) : null;
      result = { label: "Drive", yards, remaining };
      rounds[0] = { ...rounds[0], [driveYardsField]: yards != null ? Math.round(yards) : null, [driveLatField]: pos.lat, [driveLonField]: pos.lon };
      return { ...prev, [teamKey]: { ...prev[teamKey], [hole.number]: { ...s, rounds } } };
    });
    return result;
  }
  /* marks the shot at an explicit round index — used both by the manual per-round "Mark shot"
     button (which already knows exactly which round it's for) and, via computePendingShot's
     roundIndex, by the auto-detect/voice paths */
  function recordBBShotAtRound(teamKey, who, hole, roundIndex, pos, greenTarget = "back") {
    let result = null;
    setBbState((prev) => {
      const s = prev[teamKey]?.[hole.number] || defaultBBHole();
      const rounds = [...s.rounds];
      if (!rounds[roundIndex]) return prev;
      const driveLatField = who === "A" ? "driveLatA" : "driveLatB";
      const driveLonField = who === "A" ? "driveLonA" : "driveLonB";
      const anchor = roundIndex === 1
        ? rounds[0][driveLatField] != null
          ? { lat: rounds[0][driveLatField], lon: rounds[0][driveLonField] }
          : hole.teeLat != null ? { lat: hole.teeLat, lon: hole.teeLon } : null
        : rounds[roundIndex - 1]?.lat != null
        ? { lat: rounds[roundIndex - 1].lat, lon: rounds[roundIndex - 1].lon }
        : null;
      const yards = anchor ? haversineYards(anchor.lat, anchor.lon, pos.lat, pos.lon) : null;
      const aimGreen = greenAimPoint(pos.lat, pos.lon, hole, greenTarget);
      const remaining = aimGreen ? haversineYards(pos.lat, pos.lon, aimGreen.lat, aimGreen.lon) : null;
      result = { label: `Shot ${roundIndex + 1}`, yards, remaining };
      rounds[roundIndex] = { ...rounds[roundIndex], shotYards: yards != null ? Math.round(yards) : null, lat: pos.lat, lon: pos.lon };
      return { ...prev, [teamKey]: { ...prev[teamKey], [hole.number]: { ...s, rounds } } };
    });
    return result;
  }

  /* shows the club suggestion + distance for a just-recorded shot next to the voice caddy
     button, and — for the voice/auto-detect paths, or when voice caddy is on — reads it aloud */
  function announceShotResult(result, { speakAloud } = {}) {
    if (!result) return;
    /* always excludes the Driver (16 Aug) -- this always suggests a club for the shot AFTER the
       one that was just recorded (whether that was the drive itself or a later approach shot),
       so the next shot is never the tee shot. */
    const suggestion = mePlayer?.bag?.length ? formatClubSuggestion(suggestClub(mePlayer.bag, result.remaining, { excludeDriver: true })) : null;
    const yardsTxt = result.yards != null ? `${Math.round(displayDistance(result.yards, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : null;
    const remainTxt = result.remaining != null ? `${Math.round(displayDistance(result.remaining, distanceUnit))}${distanceUnit === "m" ? "m" : "y"} to the green` : null;
    const parts = [`${result.label} marked${yardsTxt ? ` (${yardsTxt})` : ""}`];
    if (remainTxt) parts.push(remainTxt);
    if (suggestion) parts.push(`suggested next club: ${suggestion}`);
    setVoiceMsg(parts.join(" · "));
    if (speakAloud) {
      const spoken = [`${result.label} recorded.`];
      if (remainTxt) spoken.push(`${remainTxt}.`);
      if (suggestion) spoken.push(`Suggested club: ${suggestion}.`);
      speak(spoken.join(" "));
    }
  }

  /* refs so the voice-caddy callback (bound once when listening starts) always sees fresh values */
  const mePlayerIdRef = useRef(mePlayerId);
  const livePosRef = useRef(livePos);
  const courseRef = useRef(course);
  const formatRef = useRef(format);
  const selectedRef = useRef(selected);
  const scoresRef = useRef(scores);
  const bbStateRef = useRef(bbState);
  const team1IdsRef = useRef(team1Ids);
  const team2IdsRef = useRef(team2Ids);
  const activeHoleRef = useRef(activeHole);
  const teeAssignRef = useRef(teeAssign);
  const greenTargetRef = useRef(greenTarget);
  useEffect(() => { mePlayerIdRef.current = mePlayerId; }, [mePlayerId]);
  useEffect(() => { livePosRef.current = livePos; }, [livePos]);
  useEffect(() => { courseRef.current = course; }, [course]);
  useEffect(() => { formatRef.current = format; }, [format]);
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  useEffect(() => { activeHoleRef.current = activeHole; });
  useEffect(() => { scoresRef.current = scores; }, [scores]);
  useEffect(() => { bbStateRef.current = bbState; }, [bbState]);
  useEffect(() => { team1IdsRef.current = team1Ids; });
  useEffect(() => { team2IdsRef.current = team2Ids; });
  useEffect(() => { teeAssignRef.current = teeAssign; }, [teeAssign]);
  useEffect(() => { greenTargetRef.current = greenTarget; }, [greenTarget]);

  const handleVoiceCommand = useCallback((kind, payload, transcript) => {
    if (kind === "error") {
      // no spoken reply — if speech recognition itself is broken, speaking to the user via the
      // same broken pipeline's assumptions isn't reliable, and a silent visible message is safer.
      // Surfaced via voiceError (greyed-out button + warning badge + tap-to-open popup — see
      // VoiceCaddyButton), not the inline voiceMsg line other commands use below.
      const known = { network: "couldn't reach the speech recognition service", "not-allowed": "microphone access was blocked", "service-not-allowed": "speech recognition isn't allowed here", "audio-capture": "no microphone was found" };
      const why = known[payload] || `error: ${payload}`;
      setVoiceError(`Voice caddy stopped hearing anything (${why}). Some browsers — Brave is the known one — start the mic but don't actually run speech recognition. Try Chrome if this keeps happening.`);
      return;
    }
    // reaching here means the recognizer just produced a real transcript, proof it's actually
    // working again — clear any stale error state from an earlier failed attempt. (Unconditional
    // rather than reading voiceError first: this callback is memoized with an empty deps array,
    // so a closed-over voiceError value would always be stale; setVoiceError("") when it's
    // already "" is a harmless no-op re-render.)
    setVoiceError("");
    // only "unmatched" itself re-sets voiceUnmatched below — clear it here for every other kind
    // so a stale "didn't catch that" badge doesn't linger once a command actually succeeds
    if (kind !== "unmatched") setVoiceUnmatched("");
    const me = mePlayerIdRef.current;
    if (!me) { setVoiceMsg("Mark a player as ⭐ you in the Players tab first."); speak("Mark a player as you first."); return; }
    // both formats now use the same per-hole view — voice/auto-detect always target whichever
    // hole is currently active there, not whatever GPS thinks is nearest
    const hole = activeHoleRef.current;
    if (!hole) {
      setVoiceMsg("No active hole right now — the round looks finished.");
      speak("No active hole to record for.");
      return;
    }

    if (kind === "unmatched") {
      // deliberately no spoken reply on its own here — a wake word alone shouldn't interrupt
      // mid-swing; the badge + popup (see VoiceCaddyButton) is what lets a mis-heard phrase be
      // diagnosed instead of looking like the mic just isn't picking anything up at all. Voice
      // caddy itself only speaks in response to the popup's own "Try again" tap (a deliberate
      // user action), not automatically on every unmatched utterance.
      setVoiceUnmatched(`Heard: "${transcript}" — didn't catch a club name or "record shot". Try "I'm using a 6 iron" or "record shot".`);
      return;
    }
    if (kind === "club") {
      if (formatRef.current === "stroke") {
        setScoreField(me, hole.number, "club", payload);
      } else {
        const t1 = team1IdsRef.current, t2 = team2IdsRef.current;
        let teamKey = null, who = null;
        if (t1.includes(me)) { teamKey = "team1"; who = t1[0] === me ? "A" : "B"; }
        else if (t2.includes(me)) { teamKey = "team2"; who = t2[0] === me ? "A" : "B"; }
        if (teamKey) patchBBClub(teamKey, hole.number, who, payload);
      }
      setVoiceMsg(`Logged ${payload} for hole ${hole.number}.`);
      speak(`Logged ${payload} for hole ${hole.number}`);
      return;
    }
    if (kind === "recordShot") {
      const pos = livePosRef.current;
      if (!pos) { setVoiceMsg('Heard "record shot" but don\'t have your GPS position yet.'); speak("Don't have your location yet."); return; }
      // "you" (the voice caddy only ever tracks mePlayerId) might be on a different tee box
      // than the shared hole object's default tee — same call-site override as the manual
      // mark-drive buttons (see markDriveForStroke's comment)
      const myTee = getTeeHole(courseRef.current, (teeAssignRef.current || {})[me] || getCourseTees(courseRef.current)[0]?.id, hole.number);
      const holeForMe = { ...hole, teeLat: myTee.teeLat, teeLon: myTee.teeLon };
      const pending = computePendingShot({
        hole: holeForMe, format: formatRef.current, mePlayerId: me, selected: selectedRef.current,
        scores: scoresRef.current, bbState: bbStateRef.current,
        team1Ids: team1IdsRef.current, team2Ids: team2IdsRef.current, greenTarget: greenTargetRef.current,
      });
      if (!pending) { setVoiceMsg('Heard "record shot" but there\'s nothing pending to mark for you right now.'); speak("Nothing to record right now."); return; }
      const posArg = { lat: pos.lat, lon: pos.lon };
      let result;
      if (pending.kind === "stroke") {
        result = pending.isDrive ? recordStrokeDrive(me, holeForMe, posArg, greenTargetRef.current) : recordStrokeNextShot(me, holeForMe, posArg, greenTargetRef.current);
      } else {
        result = pending.isDrive
          ? recordBBDrive(pending.teamKey, pending.who, holeForMe, posArg, greenTargetRef.current)
          : recordBBShotAtRound(pending.teamKey, pending.who, holeForMe, pending.roundIndex, posArg, greenTargetRef.current);
      }
      announceShotResult(result, { speakAloud: true });
    }
  }, []);

  useVoiceCaddy(voiceOn && step === "scoring", handleVoiceCommand, voiceWakeWord);

  /* auto shot-stop detection — scoped to "you" only, see computePendingShot/shotDetectorStep.
     Both formats now use the same per-hole view, so the "current hole" is always whichever hole
     is active there (the player chose it), not whatever GPS thinks is nearest. */
  const myTeeHole = activeHole ? getTeeHole(course, teeIdFor(mePlayerId), activeHole.number) : null;
  const currentHoleForMe = activeHole ? { ...activeHole, teeLat: myTeeHole.teeLat, teeLon: myTeeHole.teeLon } : null;
  const myPending = step === "scoring"
    ? computePendingShot({ hole: currentHoleForMe, format, mePlayerId, selected, scores, bbState, team1Ids, team2Ids, greenTarget })
    : null;
  const shotDetector = useShotStopDetector(step === "scoring" && !!myPending, livePos, myPending?.anchor || null);

  function abandonRound() {
    setStep("setup");
    saveKey(ACTIVE_ROUND_KEY, null);
    setResumedNotice(false);
    clearSharedRound();
  }

  function playerHandicapIndex(pid) {
    if (overrides[pid] != null && overrides[pid] !== "") return Number(overrides[pid]);
    const p = players.find((x) => x.id === pid);
    return p ? computeHandicapIndex(p.differentials.map((d) => d.value)) : null;
  }

  const par = course ? parTotal(course) : 0;

  function finishStrokeRound() {
    const date = new Date().toISOString().slice(0, 10);
    const roundScores = {};
    const updatedPlayers = players.map((p) => ({ ...p, differentials: [...p.differentials], shotStats: [...(p.shotStats || [])] }));

    selected.forEach((pid) => {
      const holesObj = {};
      let gross = 0;
      course.holes.forEach((h) => {
        const cell = scores[pid]?.[h.number] || {};
        const g = Number(cell.gross) || 0;
        gross += g;
        /* extraShots and drivePenalty weren't being carried into history at all before 15 Aug —
           a pre-existing gap that would have silently dropped any penalty tagged on a shot
           beyond the drive the moment the round was saved. Fixed here so the new per-shot
           penalty feature (and the "Other shots" column, which already reads extraShots in
           RoundDetailStroke) actually persists. */
        holesObj[h.number] = { gross: cell.gross ?? "", shape: cell.shape ?? null, putts: cell.putts ?? "", driveYards: cell.driveYards ?? null, club: cell.club ?? null, drivePenalty: cell.drivePenalty ?? null, extraShots: cell.extraShots || [] };
        const pIdx = updatedPlayers.findIndex((p) => p.id === pid);
        if (pIdx >= 0 && cell.shape) {
          updatedPlayers[pIdx].shotStats.push({ date, courseName: course.name, par: h.par, shape: cell.shape });
        }
      });
      // handicap/differential math uses whichever tee this player is assigned to, not the
      // course's legacy top-level rating/slope — those two only differ when the course has
      // more than one tee box (see the 13 Aug tee-color feature); teeById() falls back to the
      // course's single/default tee otherwise, so this is a no-op for single-tee courses.
      const tee = teeById(course, teeAssign[pid]);
      const teeSlope = tee?.slope ?? course.slope;
      const teeRating = tee?.rating ?? course.rating;
      const hi = playerHandicapIndex(pid);
      const ch = courseHandicap(hi, teeSlope, teeRating, par);
      const net = gross - ch;
      roundScores[pid] = { holes: holesObj, gross, net, courseHandicap: ch, teeId: tee?.id ?? null, teeName: tee?.name ?? null };

      const rating = teeRating != null ? teeRating : par;
      const slope = teeSlope || 113;
      const differential = ((gross - rating) * 113) / slope;
      const pIdx = updatedPlayers.findIndex((p) => p.id === pid);
      if (pIdx >= 0) updatedPlayers[pIdx].differentials.push({ value: Math.round(differential * 10) / 10, date, courseName: course.name });
    });

    const newRound = { id: uid(), format: "stroke", date, courseId: course.id, courseName: course.name, par, playerIds: [...selected], scores: roundScores };

    // if this was a shared round, fold the other players' latest known data into the saved
    // round as a read-only extra field — "me" is already represented normally above via
    // playerIds/scores, so this only needs everyone else. The shared round itself is marked
    // finished on the server (best-effort — a failed call here just leaves it to time out /
    // be cleaned up later; it doesn't block saving the round locally).
    if (sharedRound) {
      const others = (sharedRound.players || []).filter((p) => p.userId !== myUserId);
      if (others.length) {
        newRound.sharedPlayers = others.map((p) => {
          let gross = 0;
          const holes = p.holes || {};
          Object.values(holes).forEach((cell) => { gross += Number(cell?.gross) || 0; });
          return { displayName: p.displayName, holes, gross };
        });
      }
      sharedRoundFetch("finish-round.php", authTokenRef.current, { id: sharedRound.id }).catch(() => {});
    }

    setRounds([newRound, ...rounds]);
    setPlayers(updatedPlayers);
    resetAll();
  }

  function finishBetterBallRound() {
    const date = new Date().toISOString().slice(0, 10);
    const updatedPlayers = players.map((p) => ({ ...p, shotStats: [...(p.shotStats || [])] }));

    function buildTeam(teamKey, ids) {
      const holeScores = {};
      const holeDetails = {};
      let total = 0, complete = true;
      course.holes.forEach((h) => {
        const st = bbState[teamKey]?.[h.number];
        const sc = bbHoleScore(st);
        holeScores[h.number] = sc;
        if (sc == null) complete = false; else total += sc;
        if (st) holeDetails[h.number] = st;
        const firstRound = st?.rounds?.[0];
        if (firstRound) {
          const pIdxA = updatedPlayers.findIndex((p) => p.id === ids[0]);
          const pIdxB = updatedPlayers.findIndex((p) => p.id === ids[1]);
          if (pIdxA >= 0 && firstRound.shapeA) updatedPlayers[pIdxA].shotStats.push({ date, courseName: course.name, par: h.par, shape: firstRound.shapeA });
          if (pIdxB >= 0 && firstRound.shapeB) updatedPlayers[pIdxB].shotStats.push({ date, courseName: course.name, par: h.par, shape: firstRound.shapeB });
        }
      });
      // better ball doesn't use handicap math, but record which tee each player was on for
      // History/consistency with stroke play (see the 13 Aug tee-color feature)
      const teeIds = ids.map((id) => teeAssign[id] || null);
      return { playerIds: ids, teeIds, holeScores, holeDetails, total: complete ? total : total, complete };
    }

    const solo = team2Ids.length === 0;
    const team1 = buildTeam("team1", team1Ids);
    const teams = solo
      ? [{ name: "Better Ball", ...team1 }]
      : [{ name: "Team 1", ...team1 }, { name: "Team 2", ...buildTeam("team2", team2Ids) }];
    const newRound = {
      id: uid(), format: "betterball", date, courseId: course.id, courseName: course.name, par,
      teams,
    };
    setRounds([newRound, ...rounds]);
    setPlayers(updatedPlayers);
    resetAll();
  }

  function resetAll() {
    setStep("setup"); setSelected([]); setOverrides({}); setScores({}); setTeamAssign({}); setTeeAssign({}); setBbState({ team1: {}, team2: {} });
    setStartHole(1); setActiveIdx(0);
    saveKey(ACTIVE_ROUND_KEY, null);
    setResumedNotice(false);
    clearSharedRound();
  }

  if (courses.length === 0) return <div style={emptyStyle}>Add a course in the Courses tab before starting a round.</div>;
  if (players.length === 0) return <div style={emptyStyle}>Add players in the Players tab before starting a round.</div>;

  if (step === "setup") {
    return (
      <div>
        <Field label="Course">
          <select style={inputStyle} value={courseId} onChange={(e) => setCourseId(e.target.value)}>
            {courses.map((c) => <option key={c.id} value={c.id}>{c.name} (Par {parTotal(c)})</option>)}
          </select>
        </Field>

        <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, margin: "14px 0 8px" }}>Format</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 6 }}>
          <button style={{ ...btnGhost, background: format === "stroke" ? C.fairway : C.white, color: format === "stroke" ? C.white : C.fairway }} onClick={() => setFormat("stroke")}>Individual stroke play</button>
          <button style={{ ...btnGhost, background: format === "betterball" ? C.fairway : C.white, color: format === "betterball" ? C.white : C.fairway }} onClick={() => setFormat("betterball")}>Better ball</button>
        </div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 16 }}>
          {format === "betterball" ? "Works as a two-ball (you and a partner sharing one team score) or a four-ball (two teams of two)." : "One to four players, each scored individually."}
        </div>

        {format === "stroke" && (
          <div style={{ ...cardStyle, marginBottom: 16 }}>
            <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginBottom: 8 }}>
              Shared round (beta)
            </div>
            {!sharedRound ? (
              <>
                <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 10 }}>
                  Play with others, each marking their own scores on their own device. Scores sync every few seconds.
                </div>
                <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                  <button style={btnGhost} disabled={sharedRoundBusy || !course} onClick={createSharedRound}>
                    {sharedRoundBusy ? "Starting…" : "Start a shared round"}
                  </button>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    style={{ ...inputStyle, flex: 1, textTransform: "uppercase" }}
                    placeholder="Join code"
                    value={joinCodeInput}
                    onChange={(e) => setJoinCodeInput(e.target.value)}
                    maxLength={6}
                  />
                  <button style={btnGhost} disabled={sharedRoundBusy || !joinCodeInput.trim()} onClick={joinSharedRound}>
                    {sharedRoundBusy ? "Joining…" : "Join"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div style={{ fontFamily: sans, fontSize: 13, color: C.ink, marginBottom: 6 }}>
                  Join code: <span style={{ fontFamily: mono, fontWeight: 700, letterSpacing: "0.1em" }}>{sharedRound.joinCode}</span>
                </div>
                <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 10 }}>
                  Players: {(sharedRound.players || []).map((p) => p.displayName).join(", ") || "—"}
                </div>
                <button style={btnGhost} onClick={clearSharedRound}>Leave this shared round</button>
              </>
            )}
            {sharedRoundError && (
              <div style={{ fontFamily: sans, fontSize: 12, color: C.flag, marginTop: 8 }}>{sharedRoundError}</div>
            )}
          </div>
        )}

        {course && course.holes.some((h) => h.number === 10) && (
          <>
            <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, margin: "14px 0 8px" }}>Starting hole</div>
            <div style={{ display: "flex", gap: 8, marginBottom: 6 }}>
              <button style={{ ...btnGhost, background: startHole === 1 ? C.fairway : C.white, color: startHole === 1 ? C.white : C.fairway }} onClick={() => setStartHole(1)}>1st tee</button>
              <button style={{ ...btnGhost, background: startHole === 10 ? C.fairway : C.white, color: startHole === 10 ? C.white : C.fairway }} onClick={() => setStartHole(10)}>10th tee</button>
            </div>
          </>
        )}

        <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, margin: "14px 0 8px" }}>Rangefinder</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 6 }}>
          <button style={{ ...btnGhost, background: !rangefinderEnabled ? C.fairway : C.white, color: !rangefinderEnabled ? C.white : C.fairway }} onClick={() => setRangefinderEnabled(false)}>Off</button>
          <button style={{ ...btnGhost, background: rangefinderEnabled ? C.fairway : C.white, color: rangefinderEnabled ? C.white : C.fairway }} onClick={() => setRangefinderEnabled(true)}>On</button>
        </div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 16 }}>
          When on, the live distance to the green also shows an elevation-adjusted "plays as" yardage — e.g. "150y (plays 156y)" for an uphill green — using terrain elevation at your position and the green.
        </div>

        {sharedRound ? (
          <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 16 }}>
            You're scoring only your own round — everyone else in this shared round marks their own scores on their own device.
          </div>
        ) : (
        <>
        <div style={{ fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, margin: "14px 0 8px" }}>
          Select {format === "betterball" ? "2 or 4" : "up to 4"} players
        </div>
        <div style={{ display: "grid", gap: 8, marginBottom: 16 }}>
          {players.map((p) => {
            const on = selected.includes(p.id);
            const hi = computeHandicapIndex(p.differentials.map((d) => d.value));
            const courseTees = getCourseTees(course);
            const playerTeeId = teeAssign[p.id] || courseTees[0]?.id;
            return (
              <div key={p.id} onClick={() => togglePlayer(p.id)}
                style={{ ...cardStyle, cursor: "pointer",
                  borderColor: on ? C.fairway : C.line, background: on ? C.paper2 : C.white }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontFamily: sans, fontSize: 14, fontWeight: on ? 700 : 400, color: C.ink }}>{p.name}</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span style={{ fontFamily: mono, fontSize: 13, color: C.turf }}>{hi != null ? `HI ${hi.toFixed(1)}` : "HI —"}</span>
                    {on && format === "stroke" && (
                      <input
                        style={{ ...inputStyle, width: 70, padding: "4px 6px" }}
                        placeholder="override"
                        value={overrides[p.id] ?? ""}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setOverrides({ ...overrides, [p.id]: e.target.value })}
                      />
                    )}
                    {on && format === "betterball" && isFourBall && (
                      <div onClick={(e) => e.stopPropagation()} style={{ display: "flex", gap: 6 }}>
                        {[1, 2].map((t) => (
                          <button key={t} onClick={() => setTeam(p.id, t)}
                            style={{ fontSize: 13, padding: "6px 12px", borderRadius: 5, cursor: "pointer", fontFamily: sans, fontWeight: 600,
                              border: `1px solid ${teamAssign[p.id] === t ? (t === 1 ? C.team1 : C.team2) : C.line}`,
                              background: teamAssign[p.id] === t ? (t === 1 ? C.team1 : C.team2) : C.white,
                              color: teamAssign[p.id] === t ? C.white : C.ink }}>
                            Team {t}
                          </button>
                        ))}
                      </div>
                    )}
                    {on && format === "betterball" && isTwoBall && (
                      <span style={{ fontFamily: sans, fontSize: 12, color: C.turf }}>Partners</span>
                    )}
                  </div>
                </div>
                {on && courseTees.length > 1 && (
                  <div onClick={(e) => e.stopPropagation()} style={{ marginTop: 8 }}>
                    <PlayerTeeChips
                      player={p}
                      course={course}
                      teeId={playerTeeId}
                      onSelectTee={(teeId) => setPlayerTee(p.id, teeId)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {format === "betterball" && isFourBall && !teamsReady && (
          <div style={{ fontFamily: sans, fontSize: 12, color: C.flag, marginBottom: 10 }}>Assign exactly 2 players to Team 1 and 2 to Team 2.</div>
        )}
        {format === "betterball" && selected.length > 0 && !isTwoBall && !isFourBall && (
          <div style={{ fontFamily: sans, fontSize: 12, color: C.flag, marginBottom: 10 }}>Better ball needs exactly 2 or 4 players — pick a different count or switch to stroke play.</div>
        )}
        {selected.length === 0 && (
          <div style={{ fontFamily: sans, fontSize: 12, color: C.flag, marginBottom: 10 }}>Select at least one player above to start.</div>
        )}
        </>
        )}
        <button style={btnPrimary} disabled={sharedRound ? !mePlayerId : (selected.length === 0 || !teamsReady)} onClick={beginRound}>Start round →</button>
      </div>
    );
  }

  /* ---- scoring: stroke play (per-hole focused view) ---- */
  if (format === "stroke") {
    const totalHoles = playOrder.length;
    const showHalfway = totalHoles === 18;

    function markDriveForStroke(pid) {
      const h = activeHole;
      if (!h) return;
      // override the shared hole's tee anchor with this player's own tee box, if their
      // assigned tee has one (13 Aug tee-color feature) — recordStrokeDrive reads teeLat/teeLon
      // from whichever hole object it's given, so this is a plain call-site substitution
      const pTee = getTeeHole(course, teeIdFor(pid), h.number);
      const hForP = { ...h, teeLat: pTee.teeLat, teeLon: pTee.teeLon };
      setDriveModal({
        hole: hForP,
        label: players.find((p) => p.id === pid)?.name || "Player",
        shotLabel: "drive",
        // pre-fill with current GPS position (16 Aug, per user request) — the modal still lets
        // you tap the map to adjust it, but you're no longer forced to place the pin manually
        // every time; only falls back to no pin if GPS isn't available yet.
        initialPos: livePos ? { lat: livePos.lat, lng: livePos.lon } : null,
        onSave: (yd, lat, lng) => {
          const result = recordStrokeDrive(pid, hForP, { lat, lon: lng }, greenTarget);
          if (pid === mePlayerId) announceShotResult(result, { speakAloud: false });
          setDriveModal(null);
        },
      });
    }
    function markNextShotForStroke(pid) {
      const h = activeHole;
      if (!h) return;
      const pTee = getTeeHole(course, teeIdFor(pid), h.number);
      const hForP = { ...h, teeLat: pTee.teeLat, teeLon: pTee.teeLon };
      const cell = scores[pid]?.[h.number] || {};
      const extra = cell.extraShots || [];
      const prevPt = extra.length ? extra[extra.length - 1] : cell.driveLat != null ? { lat: cell.driveLat, lon: cell.driveLon } : null;
      setDriveModal({
        hole: hForP,
        label: players.find((p) => p.id === pid)?.name || "Player",
        shotLabel: "next shot",
        fromLat: prevPt?.lat, fromLon: prevPt?.lon,
        initialPos: livePos ? { lat: livePos.lat, lng: livePos.lon } : null,
        onSave: (yd, lat, lng) => {
          const result = recordStrokeNextShot(pid, hForP, { lat, lon: lng }, greenTarget);
          if (pid === mePlayerId) announceShotResult(result, { speakAloud: false });
          setDriveModal(null);
        },
      });
    }
    function subtotalFor(pid, holesSlice) {
      return holesSlice.reduce((s, h) => s + (Number(scores[pid]?.[h.number]?.gross) || 0), 0);
    }

    const rows = [];
    for (let idx = 0; idx < totalHoles; idx++) {
      const h = playOrder[idx];
      if (idx < activeIdx) {
        rows.push(
          <div
            key={h.number}
            onClick={() => setActiveIdx(idx)}
            style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: idx % 2 === 0 ? C.white : C.paper, borderBottom: `1px solid ${C.line}`, cursor: "pointer", fontFamily: mono }}
          >
            <div style={{ width: 28, fontSize: 13, fontWeight: 700, color: C.ink }}>{h.number}</div>
            <div style={{ width: 26, fontSize: 12, color: C.turf }}>{h.par}</div>
            {selected.map((pid) => {
              const cell = scores[pid]?.[h.number] || {};
              return (
                <div key={pid} style={{ flex: 1, minWidth: 0, display: "flex", justifyContent: "center" }}>
                  <ScoreBadge gross={cell.gross} par={h.par} />
                </div>
              );
            })}
          </div>
        );
      } else if (idx === activeIdx) {
        rows.push(
          <StrokeHoleCard
            key={h.number}
            hole={h}
            isLast={idx === totalHoles - 1}
            players={players}
            selected={selected}
            scores={scores}
            distanceUnit={distanceUnit}
            livePos={livePos}
            mePlayer={mePlayer}
            course={course}
            teeAssign={teeAssign}
            greenTarget={greenTarget}
            rangefinderEnabled={rangefinderEnabled}
            onSetGreenTarget={setGreenTarget}
            onScoreField={setScoreField}
            onMarkDrive={markDriveForStroke}
            onMarkNextShot={markNextShotForStroke}
            onNext={() => { if (sharedRound) pushSharedHole(); setActiveIdx((i) => Math.min(i + 1, totalHoles)); }}
            alertPid={shotDetector.fired && myPending && !driveModal ? mePlayerId : null}
            alertIsDrive={myPending?.isDrive}
          />
        );
      }
      if (idx === 8 && showHalfway && idx < activeIdx) {
        rows.push(
          <div key="out" style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: C.line, borderBottom: `1px solid ${C.line}`, fontFamily: mono, fontWeight: 700 }}>
            <div style={{ width: 54, fontSize: 12, color: C.fairwayDark }}>OUT</div>
            {selected.map((pid) => (
              <div key={pid} style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13 }}>{subtotalFor(pid, playOrder.slice(0, 9))}</div>
            ))}
          </div>
        );
      }
    }
    if (roundComplete) {
      if (showHalfway) {
        rows.push(
          <div key="in" style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: C.line, borderBottom: `1px solid ${C.line}`, fontFamily: mono, fontWeight: 700 }}>
            <div style={{ width: 54, fontSize: 12, color: C.fairwayDark }}>IN</div>
            {selected.map((pid) => (
              <div key={pid} style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13 }}>{subtotalFor(pid, playOrder.slice(9))}</div>
            ))}
          </div>
        );
      }
      rows.push(
        <div key="total" style={{ display: "flex", alignItems: "center", padding: "9px 10px", background: C.fairway, fontFamily: mono, fontWeight: 700 }}>
          <div style={{ width: 54, fontSize: 12, color: C.white }}>TOTAL</div>
          {selected.map((pid) => (
            <div key={pid} style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 15, color: C.white }}>{subtotalFor(pid, playOrder)}</div>
          ))}
        </div>
      );
    }

    return (
      <div>
        {resumedNotice && (
          <div style={{ background: C.paper2, border: `1px solid ${C.brass}`, borderRadius: 6, padding: "8px 12px", fontFamily: sans, fontSize: 12, color: C.fairway, marginBottom: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>Resumed your in-progress round.</span>
            <button onClick={() => setResumedNotice(false)} style={{ background: "transparent", border: "none", color: C.fairway, cursor: "pointer", fontSize: 14 }}>×</button>
          </div>
        )}
        {/* course name/round type now live in the ribbon's compact header (see App()); Voice
            caddy nests next to the wind panel here instead of sitting in a local heading row,
            and Back to setup lives in the ribbon's hamburger menu — both freeing up vertical
            space on the scoring screen, per the "more room while scoring" request.
            `alignItems: "stretch"` (rather than flex-start) makes the Voice caddy button match
            the wind panel's height exactly, whatever that height ends up being — see
            VoiceCaddyButton's `height: "100%"`. */}
        <div style={{ display: "flex", gap: 8, alignItems: "stretch", marginBottom: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <WindIndicator wind={wind} compass={compass} unit={distanceUnit === "m" ? "kmh" : "mph"} />
          </div>
          <VoiceCaddyButton voiceOn={voiceOn} setVoiceOn={setVoiceOn} voiceMsg={voiceMsg} voiceError={voiceError} voiceUnmatched={voiceUnmatched} setVoiceUnmatched={setVoiceUnmatched} mePlayer={mePlayer} wakeWord={voiceWakeWord} />
        </div>
        <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, overflow: "hidden" }}>
          {selected.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", padding: "6px 10px", background: C.fairway, fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.03em" }}>
              <div style={{ width: 28, color: C.white }}>#</div>
              <div style={{ width: 26 }} />
              {selected.map((pid) => (
                <div key={pid} style={{ flex: 1, minWidth: 0, textAlign: "center", color: C.white, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {players.find((p) => p.id === pid)?.name}
                </div>
              ))}
            </div>
          )}
          {rows}
        </div>
        {roundComplete && (
          <div style={{ marginTop: 16, textAlign: "right" }}>
            <button style={btnPrimary} onClick={finishStrokeRound}>Finish & save round</button>
          </div>
        )}
        {driveModal && (
          <DriveMapModal
            hole={driveModal.hole}
            label={driveModal.label}
            shotLabel={driveModal.shotLabel}
            fromLat={driveModal.fromLat}
            fromLon={driveModal.fromLon}
            initialPos={driveModal.initialPos}
            distanceUnit={distanceUnit}
            greenTarget={greenTarget}
            onSetGreenTarget={setGreenTarget}
            onCancel={() => setDriveModal(null)}
            onSave={driveModal.onSave}
          />
        )}
      </div>
    );
  }

  /* ---- scoring: better ball (per-hole focused view, same shape as stroke play) ---- */
  const pA1 = players.find((p) => p.id === team1Ids[0]), pB1 = players.find((p) => p.id === team1Ids[1]);
  const pA2 = players.find((p) => p.id === team2Ids[0]), pB2 = players.find((p) => p.id === team2Ids[1]);
  const solo = team2Ids.length === 0;
  const totalHoles = playOrder.length;
  const showHalfway = totalHoles === 18;

  function updateBB(teamKey, holeNumber, nextState) {
    setBbState((prev) => ({ ...prev, [teamKey]: { ...prev[teamKey], [holeNumber]: nextState } }));
  }
  function markDriveForBB(teamKey, h, who, currentState, playerName) {
    const pid = who === "A" ? (teamKey === "team1" ? team1Ids[0] : team2Ids[0]) : (teamKey === "team1" ? team1Ids[1] : team2Ids[1]);
    // same call-site tee override as stroke play's markDriveForStroke — see that function's comment
    const pTee = getTeeHole(course, teeIdFor(pid), h.number);
    const hForP = { ...h, teeLat: pTee.teeLat, teeLon: pTee.teeLon };
    setDriveModal({
      hole: hForP,
      label: playerName || "Player",
      shotLabel: "drive",
      // pre-fill with current GPS position (16 Aug) — see markDriveForStroke's identical comment
      initialPos: livePos ? { lat: livePos.lat, lng: livePos.lon } : null,
      onSave: (yd, lat, lng) => {
        const result = recordBBDrive(teamKey, who, hForP, { lat, lon: lng }, greenTarget);
        if (pid === mePlayerId) announceShotResult(result, { speakAloud: false });
        setDriveModal(null);
      },
    });
  }
  function markNextShotForBB(teamKey, h, who, roundIndex, playerName) {
    const pid = who === "A" ? (teamKey === "team1" ? team1Ids[0] : team2Ids[0]) : (teamKey === "team1" ? team1Ids[1] : team2Ids[1]);
    const pTee = getTeeHole(course, teeIdFor(pid), h.number);
    const hForP = { ...h, teeLat: pTee.teeLat, teeLon: pTee.teeLon };
    const s = bbState[teamKey]?.[h.number] || defaultBBHole();
    const driveLatField = who === "A" ? "driveLatA" : "driveLatB";
    const driveLonField = who === "A" ? "driveLonA" : "driveLonB";
    const anchor = roundIndex === 1
      ? s.rounds[0]?.[driveLatField] != null
        ? { lat: s.rounds[0][driveLatField], lon: s.rounds[0][driveLonField] }
        : hForP.teeLat != null ? { lat: hForP.teeLat, lon: hForP.teeLon } : null
      : s.rounds[roundIndex - 1]?.lat != null
      ? { lat: s.rounds[roundIndex - 1].lat, lon: s.rounds[roundIndex - 1].lon }
      : null;
    setDriveModal({
      hole: hForP,
      label: playerName || "Player",
      shotLabel: `shot ${roundIndex + 1}`,
      fromLat: anchor?.lat, fromLon: anchor?.lon,
      initialPos: livePos ? { lat: livePos.lat, lng: livePos.lon } : null,
      onSave: (yd, lat, lng) => {
        const result = recordBBShotAtRound(teamKey, who, hForP, roundIndex, { lat, lon: lng }, greenTarget);
        if (pid === mePlayerId) announceShotResult(result, { speakAloud: false });
        setDriveModal(null);
      },
    });
  }
  const t1Total = course.holes.reduce((s, h) => s + (bbHoleScore(bbState.team1?.[h.number]) || 0), 0);
  const t2Total = course.holes.reduce((s, h) => s + (bbHoleScore(bbState.team2?.[h.number]) || 0), 0);
  function bbSubtotalFor(teamKey, holesSlice) {
    return holesSlice.reduce((s, h) => s + (bbHoleScore(bbState[teamKey]?.[h.number]) || 0), 0);
  }

  const rows = [];
  for (let idx = 0; idx < totalHoles; idx++) {
    const h = playOrder[idx];
    if (idx < activeIdx) {
      rows.push(
        <div
          key={h.number}
          onClick={() => setActiveIdx(idx)}
          style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: idx % 2 === 0 ? C.white : C.paper, borderBottom: `1px solid ${C.line}`, cursor: "pointer", fontFamily: mono }}
        >
          <div style={{ width: 28, fontSize: 13, fontWeight: 700, color: C.ink }}>{h.number}</div>
          <div style={{ width: 26, fontSize: 12, color: C.turf }}>{h.par}</div>
          <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 15, fontWeight: 700, color: C.team1 }}>{bbHoleScore(bbState.team1?.[h.number]) ?? "–"}</div>
          {!solo && <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 15, fontWeight: 700, color: C.team2 }}>{bbHoleScore(bbState.team2?.[h.number]) ?? "–"}</div>}
        </div>
      );
    } else if (idx === activeIdx) {
      rows.push(
        <BetterBallFocusedHole
          key={h.number}
          hole={h}
          isLast={idx === totalHoles - 1}
          solo={solo}
          pA1={pA1} pB1={pB1} pA2={pA2} pB2={pB2}
          team1Ids={team1Ids} team2Ids={team2Ids}
          bbState={bbState}
          distanceUnit={distanceUnit}
          livePos={livePos}
          mePlayerId={mePlayerId}
          mePlayer={mePlayer}
          course={course}
          teeAssign={teeAssign}
          greenTarget={greenTarget}
          rangefinderEnabled={rangefinderEnabled}
          onSetGreenTarget={setGreenTarget}
          onUpdateTeam1={(s) => updateBB("team1", h.number, s)}
          onUpdateTeam2={(s) => updateBB("team2", h.number, s)}
          onMarkDrive1={(who) => markDriveForBB("team1", h, who, bbState.team1?.[h.number], who === "A" ? pA1?.name : pB1?.name)}
          onMarkShot1={(who, roundIdx) => markNextShotForBB("team1", h, who, roundIdx, who === "A" ? pA1?.name : pB1?.name)}
          onMarkDrive2={(who) => markDriveForBB("team2", h, who, bbState.team2?.[h.number], who === "A" ? pA2?.name : pB2?.name)}
          onMarkShot2={(who, roundIdx) => markNextShotForBB("team2", h, who, roundIdx, who === "A" ? pA2?.name : pB2?.name)}
          onNext={() => setActiveIdx((i) => Math.min(i + 1, totalHoles))}
          alertTeamKey={shotDetector.fired && myPending && myPending.kind === "bb" && !driveModal ? myPending.teamKey : null}
          alertWho={myPending?.who}
          alertIsDrive={myPending?.isDrive}
          alertRoundIndex={myPending?.roundIndex}
        />
      );
    }
    if (idx === 8 && showHalfway && idx < activeIdx) {
      rows.push(
        <div key="out" style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: C.line, borderBottom: `1px solid ${C.line}`, fontFamily: mono, fontWeight: 700 }}>
          <div style={{ width: 54, fontSize: 12, color: C.fairwayDark }}>OUT</div>
          <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13, color: C.team1 }}>{bbSubtotalFor("team1", playOrder.slice(0, 9))}</div>
          {!solo && <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13, color: C.team2 }}>{bbSubtotalFor("team2", playOrder.slice(0, 9))}</div>}
        </div>
      );
    }
  }
  if (roundComplete) {
    if (showHalfway) {
      rows.push(
        <div key="in" style={{ display: "flex", alignItems: "center", padding: "7px 10px", background: C.line, borderBottom: `1px solid ${C.line}`, fontFamily: mono, fontWeight: 700 }}>
          <div style={{ width: 54, fontSize: 12, color: C.fairwayDark }}>IN</div>
          <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13, color: C.team1 }}>{bbSubtotalFor("team1", playOrder.slice(9))}</div>
          {!solo && <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 13, color: C.team2 }}>{bbSubtotalFor("team2", playOrder.slice(9))}</div>}
        </div>
      );
    }
    rows.push(
      <div key="total" style={{ display: "flex", alignItems: "center", padding: "9px 10px", background: C.fairway, fontFamily: mono, fontWeight: 700 }}>
        <div style={{ width: 54, fontSize: 12, color: C.white }}>TOTAL</div>
        <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 15, color: C.white }}>{t1Total}</div>
        {!solo && <div style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 15, color: C.white }}>{t2Total}</div>}
      </div>
    );
  }

  return (
    <div>
      {resumedNotice && (
        <div style={{ background: C.paper2, border: `1px solid ${C.brass}`, borderRadius: 6, padding: "8px 12px", fontFamily: sans, fontSize: 12, color: C.fairway, marginBottom: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>Resumed your in-progress round.</span>
          <button onClick={() => setResumedNotice(false)} style={{ background: "transparent", border: "none", color: C.fairway, cursor: "pointer", fontSize: 14 }}>×</button>
        </div>
      )}
      {/* see the matching comment in the stroke-play branch above — same ribbon-header move,
          same alignItems: "stretch" height-matching */}
      <div style={{ display: "flex", gap: 8, alignItems: "stretch", marginBottom: 10 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <WindIndicator wind={wind} compass={compass} unit={distanceUnit === "m" ? "kmh" : "mph"} />
        </div>
        <VoiceCaddyButton voiceOn={voiceOn} setVoiceOn={setVoiceOn} voiceMsg={voiceMsg} voiceError={voiceError} voiceUnmatched={voiceUnmatched} setVoiceUnmatched={setVoiceUnmatched} mePlayer={mePlayer} wakeWord={voiceWakeWord} />
      </div>
      <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginBottom: 14 }}>
        {solo ? (
          <>Score ({pA1?.name} & {pB1?.name}): <b style={{ color: C.team1 }}>{t1Total}</b></>
        ) : (
          <>
            Team 1 ({pA1?.name} & {pB1?.name}): <b style={{ color: C.team1 }}>{t1Total}</b> &nbsp;·&nbsp;
            Team 2 ({pA2?.name} & {pB2?.name}): <b style={{ color: C.team2 }}>{t2Total}</b>
          </>
        )}
        <div style={{ marginTop: 4 }}>Better-ball rounds are logged in history but don't count toward individual handicap index.</div>
      </div>
      <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", padding: "6px 10px", background: C.fairway, fontFamily: sans, fontSize: 11, textTransform: "uppercase", letterSpacing: "0.03em" }}>
          <div style={{ width: 28, color: C.white }}>#</div>
          <div style={{ width: 26 }} />
          <div style={{ flex: 1, minWidth: 0, textAlign: "center", color: C.white }}>{solo ? "Better Ball" : "Team 1"}</div>
          {!solo && <div style={{ flex: 1, minWidth: 0, textAlign: "center", color: C.white }}>Team 2</div>}
        </div>
        {rows}
      </div>
      {roundComplete && (
        <div style={{ marginTop: 16, textAlign: "right" }}>
          <button style={btnPrimary} onClick={finishBetterBallRound}>Finish & save round</button>
        </div>
      )}
      {driveModal && (
        <DriveMapModal
          hole={driveModal.hole}
          label={driveModal.label}
          shotLabel={driveModal.shotLabel}
          fromLat={driveModal.fromLat}
          fromLon={driveModal.fromLon}
          initialPos={driveModal.initialPos}
          distanceUnit={distanceUnit}
          greenTarget={greenTarget}
          onSetGreenTarget={setGreenTarget}
          onCancel={() => setDriveModal(null)}
          onSave={driveModal.onSave}
        />
      )}
    </div>
  );
}

/* ================= ROUND DETAIL COMPONENTS ================= */
function ShotChip({ label, colorKey }) {
  const color = colorKey ? SHAPE_COLOR[colorKey] : C.line;
  return (
    <span style={{
      display: "inline-block", padding: "1px 5px", margin: "1px 2px 1px 0", borderRadius: 4,
      fontSize: 10, fontFamily: sans, fontWeight: 700, color: colorKey ? C.white : C.ink, background: color,
      maxWidth: "100%", overflowWrap: "break-word",
    }}>
      {label}
    </span>
  );
}

/* Tighter th/td styles for the Better Ball round-detail table (14 Aug) — the shared thStyle/
   tdStyle were sized for the wider stroke-play tables and, combined with the "Putts" cell's
   whiteSpace: "nowrap" sub-labels ("better ball (Name's)" / "own: A x · B y"), were forcing the
   table wider than a phone screen so the Score column spilled off the right edge. These use
   smaller padding/font and allow wrapping so every column stays inside the viewport. */
const bbThStyle = { ...thStyle, padding: "6px 5px", fontSize: 10 };
const bbTdStyle = { ...tdStyle, padding: "6px 5px", fontSize: 12, verticalAlign: "top", overflowWrap: "break-word" };

/* Per-hole ball-usage + shot totals for a Better Ball team, derived entirely from data already
   recorded (no new fields) — added 14 Aug per the user's request for these 3 stats:
   how many times each player's ball was used off the green (every round's continueWith except
   the hole's last one), how many times on the green (the last round's continueWith — the same
   value used for the on-green banner/chip), and each player's total shot count. Shot totals are
   an approximation faithful to what this app actually tracks: both players are recorded hitting
   their own tee shot every hole (round 0), but from round 1 onward only the ball that was
   selected to continue gets its shots recorded (the other ball is treated as picked up) — so a
   "total shots" here means shots recorded for the ball actually played, not two fully independent
   scorecards. */
function bbPlayerUsageStats(holeDetails) {
  const stats = { offGreen: { A: 0, B: 0 }, onGreen: { A: 0, B: 0 }, shots: { A: 0, B: 0 } };
  Object.values(holeDetails || {}).forEach((detail) => {
    const rounds = detail?.rounds;
    if (!rounds || !rounds.length) return;
    stats.shots.A += 1; // both players always hit a tee shot (round 0)
    stats.shots.B += 1;
    for (let i = 0; i < rounds.length - 1; i++) {
      const who = rounds[i].continueWith;
      if (who === "A" || who === "B") stats.offGreen[who] += 1;
    }
    for (let i = 1; i < rounds.length; i++) {
      const who = rounds[i - 1].continueWith;
      if (who === "A" || who === "B") stats.shots[who] += 1;
    }
    // penalty strokes count as real shots too (15 Aug) — same attribution rule as
    // bbPenaltyStrokes: round 0's penalty only counts for whichever ball actually continued,
    // every later round's penalty always belongs to that round's one tracked player
    if (rounds[0].continueWith === "A" && rounds[0].penaltyA) stats.shots.A += 1;
    if (rounds[0].continueWith === "B" && rounds[0].penaltyB) stats.shots.B += 1;
    for (let i = 1; i < rounds.length; i++) {
      const who = rounds[i - 1].continueWith;
      if ((who === "A" || who === "B") && rounds[i].penalty) stats.shots[who] += 1;
    }
    if (detail.puttMode) {
      const lastWho = rounds[rounds.length - 1].continueWith;
      if (lastWho === "A" || lastWho === "B") stats.onGreen[lastWho] += 1;
      if (detail.puttMode === "better") {
        const putts = Number(detail.betterPutts);
        if (!isNaN(putts) && lastWho) stats.shots[lastWho] += putts;
      } else if (detail.puttMode === "own") {
        const a = Number(detail.ownPutts?.A), b = Number(detail.ownPutts?.B);
        if (!isNaN(a)) stats.shots.A += a;
        if (!isNaN(b)) stats.shots.B += b;
      }
    }
  });
  return stats;
}

/* Fairways/greens hit off the tee + putting distribution per player, for the "More stats" panel
   (15 Aug). Fairways hit uses each hole's par (from courseHoles) to know whether "on target"
   means the ShapeSelector's "fairway" value (par 4/5) or its "green" value (par 3) — same
   target-shape logic as computeRoundStats uses for stroke play. Putting distribution buckets by
   how many putts each player took (1/2/3/4+), read from ownPutts.A/B — now always collected
   regardless of puttMode (see BetterBallHoleCard's on-green panel), though older rounds saved
   before that change may only have ownPutts filled in for "own ball" holes. */
function bbAdvancedStats(holeDetails, courseHoles) {
  const stats = {
    fairways: { A: { hit: 0, attempts: 0 }, B: { hit: 0, attempts: 0 } },
    putts: { A: {}, B: {} },
  };
  Object.entries(holeDetails || {}).forEach(([hn, detail]) => {
    const par = courseHoles?.find((h) => String(h.number) === String(hn))?.par;
    const round0 = detail?.rounds?.[0];
    if (round0 && par != null) {
      const target = par === 3 ? "green" : "fairway";
      ["A", "B"].forEach((who) => {
        const shape = who === "A" ? round0.shapeA : round0.shapeB;
        if (shape) {
          stats.fairways[who].attempts += 1;
          if (shape === target) stats.fairways[who].hit += 1;
        }
      });
    }
    ["A", "B"].forEach((who) => {
      const raw = detail?.ownPutts?.[who];
      const n = raw !== "" && raw != null ? Number(raw) : null;
      /* n >= 0, not n > 0 — a hole-out/chip-in is a real, countable 0-putt hole (15 Aug), not
         a "no data" case. Bucketed 0/1/2/3/4/5+ to match the picker's 0-4 main grid + "+" for
         5-9 (see PuttPickerModal). */
      if (n != null && !isNaN(n) && n >= 0) {
        const key = n >= 5 ? "5+" : String(n);
        stats.putts[who][key] = (stats.putts[who][key] || 0) + 1;
      }
    });
  });
  return stats;
}

/* ---------- compact scorecard (19 Aug) ----------
   Replaces the old dense Hole/Par/Score/Putts/Drive/Club/Other-shots table in the History round
   view with the mockup's compact Out/In badge grid — per the user's explicit choice to replace
   rather than keep both. The dropped per-hole shot detail (putts/drive/club/penalties) isn't
   gone from the app, just from this glance view: putts and penalties are now aggregate stats in
   the Stats drawer; raw per-shot drive/club detail has no home in either view right now (flagged
   to the user rather than silently lost). */
function chunkHoles(holes, size) {
  const out = [];
  for (let i = 0; i < holes.length; i += size) out.push(holes.slice(i, i + size));
  return out;
}
function ScoreBadgeFilled({ gross, par }) {
  if (gross == null || gross === "" || par == null)
    return <span style={{ color: C.line, fontFamily: mono, fontSize: 12 }}>–</span>;
  const diff = gross - par;
  let bg = "transparent", color = C.ink, border = "none";
  if (diff <= -2) { bg = C.gold; color = C.ink; }
  else if (diff === -1) { bg = C.fairway; color = C.white; }
  else if (diff === 0) { bg = "transparent"; color = C.ink; }
  else if (diff === 1) { bg = C.paper2; color = C.ink; border = `1px solid ${C.line}`; }
  else if (diff === 2) { bg = C.flag; color = C.white; }
  else { bg = C.fairwayDark; color = C.white; }
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", justifyContent: "center", width: 22, height: 22,
      borderRadius: 5, fontWeight: 700, fontSize: 12, fontFamily: mono, background: bg, color, border,
    }}>
      {gross}
    </span>
  );
}
const scTh = { textAlign: "center", padding: "4px 2px", fontFamily: sans, fontSize: 9.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", color: C.white, background: C.fairway };
const scTdLabel = { textAlign: "left", padding: "4px 4px", fontFamily: sans, fontSize: 9.5, textTransform: "uppercase", letterSpacing: "0.04em", color: C.turf, whiteSpace: "nowrap" };
const scTdMuted = { textAlign: "center", padding: "3px 2px", color: C.turf, fontSize: 10.5, fontFamily: mono };
const scTd = { textAlign: "center", padding: "3px 2px", fontFamily: mono, fontSize: 12 };

function CompactScorecard({ courseHoles, holesData }) {
  const sorted = [...courseHoles].sort((a, b) => a.number - b.number);
  const chunks = chunkHoles(sorted, 9);
  if (!chunks.length) return null;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {chunks.map((chunk, ci) => {
        const label = chunks.length > 1 ? (ci === 0 ? "Out" : ci === 1 ? "In" : `Nine ${ci + 1}`) : null;
        const parTotal = chunk.reduce((sum, h) => sum + (Number(h.par) || 0), 0);
        let scoreTotal = 0, scoreCounted = 0;
        chunk.forEach((h) => {
          const cell = holesData[h.number];
          if (cell && cell.gross !== "" && cell.gross != null && !isNaN(Number(cell.gross))) {
            scoreTotal += Number(cell.gross); scoreCounted += 1;
          }
        });
        return (
          <div key={ci} style={{ overflowX: "auto", minWidth: 0 }}>
            <table style={{ borderCollapse: "collapse", width: "100%", tableLayout: "fixed" }}>
              <thead>
                <tr>
                  <th style={{ ...scTh, textAlign: "left", width: 34 }}>Hole</th>
                  {chunk.map((h) => <th key={h.number} style={scTh}>{h.number}</th>)}
                  {label && <th style={scTh}>{label}</th>}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td style={scTdLabel}>Hcp</td>
                  {chunk.map((h) => <td key={h.number} style={scTdMuted}>{h.strokeIndex ?? "—"}</td>)}
                  {label && <td style={scTdMuted}></td>}
                </tr>
                <tr>
                  <td style={scTdLabel}>Par</td>
                  {chunk.map((h) => <td key={h.number} style={scTd}>{h.par}</td>)}
                  {label && <td style={{ ...scTd, fontWeight: 700 }}>{parTotal}</td>}
                </tr>
                <tr>
                  <td style={scTdLabel}>Score</td>
                  {chunk.map((h) => (
                    <td key={h.number} style={scTd}>
                      <ScoreBadgeFilled gross={holesData[h.number]?.gross} par={h.par} />
                    </td>
                  ))}
                  {label && <td style={{ ...scTd, fontWeight: 700 }}>{scoreCounted ? scoreTotal : "—"}</td>}
                </tr>
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

/* ---------- landscape detail scorecard (19 Aug) ----------
   The compact portrait scorecard above deliberately dropped per-hole club/drive-distance/putts/
   penalties to stay glanceable — this is where that detail lives instead, in a wide table that
   only makes sense once the phone is rotated and there's room for it. Own-data version of the
   reference screenshot's expanded table: same idea (Hole/Hcp/Par header, then a stacked block per
   player with several stat rows underneath), but only rows Linksman can actually back with real
   numbers. "Match play", "Chips", and "Sand shots" from the reference are left out on purpose —
   there's no match-play format and no chip/sand tracking yet (both explicitly future work, not
   faked with placeholder dashes for every hole). "Gross pts" is included even though the
   reference-inspired name doesn't map 1:1 onto anything already in this file — it's just
   stablefordPoints() computed with 0 strokes received instead of the real course handicap
   allowance, i.e. "what would this hole be worth playing off scratch", which is real and useful
   next to the handicap-adjusted "Points" row. */
function useOrientation() {
  const getOrientation = () => (typeof window !== "undefined" && window.innerWidth > window.innerHeight ? "landscape" : "portrait");
  const [orientation, setOrientation] = useState(getOrientation);
  useEffect(() => {
    const onChange = () => setOrientation(getOrientation());
    window.addEventListener("resize", onChange);
    window.addEventListener("orientationchange", onChange);
    return () => {
      window.removeEventListener("resize", onChange);
      window.removeEventListener("orientationchange", onChange);
    };
  }, []);
  return orientation;
}
function fmtRel(diff) {
  if (diff == null) return "—";
  return diff === 0 ? "E" : diff > 0 ? `+${diff}` : `${diff}`;
}
/* Per-hole + Out/In/Tot totals for one player, computed once up front so the table renderer
   below just reads values instead of recomputing per cell. */
function computePlayerHoleMetrics(round, pid, courseHoles) {
  const s = round.scores[pid] || {};
  const holesData = s.holes || {};
  const ch = s.courseHandicap ?? 0;
  const sorted = [...courseHoles].sort((a, b) => a.number - b.number);
  const perHole = {};
  sorted.forEach((h) => {
    const cell = holesData[h.number];
    const gross = cell && cell.gross !== "" && cell.gross != null ? Number(cell.gross) : null;
    const strokes = strokesOnHole(ch, h.strokeIndex);
    let penalties = null;
    if (cell) {
      penalties = cell.drivePenalty ? 1 : 0;
      (cell.extraShots || []).forEach((es) => { if (es.penalty) penalties += 1; });
    }
    perHole[h.number] = {
      par: h.par,
      gross,
      rel: gross != null ? gross - h.par : null,
      net: gross != null ? gross - strokes : null,
      points: gross != null ? stablefordPoints(gross, h.par, strokes) : null,
      grossPts: gross != null ? stablefordPoints(gross, h.par, 0) : null,
      putts: cell && cell.putts !== "" && cell.putts != null ? Number(cell.putts) : null,
      penalties,
      club: cell?.club || null,
      drive: cell?.driveYards ?? null,
    };
  });
  const sumMetric = (holeList, key) => {
    let total = 0, has = false;
    holeList.forEach((h) => {
      const v = perHole[h.number]?.[key];
      if (v != null) { total += v; has = true; }
    });
    return has ? total : null;
  };
  const totalsFor = (holeList) => ({
    gross: sumMetric(holeList, "gross"),
    rel: sumMetric(holeList, "rel"),
    net: sumMetric(holeList, "net"),
    points: sumMetric(holeList, "points"),
    grossPts: sumMetric(holeList, "grossPts"),
    putts: sumMetric(holeList, "putts"),
    penalties: sumMetric(holeList, "penalties"),
  });
  const out9 = sorted.slice(0, 9), in9 = sorted.slice(9, 18);
  return { perHole, totals: { out: totalsFor(out9), in: totalsFor(in9), full: totalsFor(sorted) } };
}
function fmtTotal(key, totals) {
  if (!totals || !(key in totals)) return "";
  const v = totals[key];
  if (v == null) return "—";
  return key === "rel" ? fmtRel(v) : v;
}
const lsTh = { textAlign: "center", padding: "5px 5px", fontFamily: sans, fontSize: 10.5, fontWeight: 700, color: C.white, background: C.fairwayDark, whiteSpace: "nowrap" };
const lsRowLabel = { textAlign: "left", padding: "4px 8px", fontFamily: sans, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.03em", color: C.turf, whiteSpace: "nowrap", position: "sticky", left: 0, background: C.white };
const lsCell = { textAlign: "center", padding: "4px 4px", fontFamily: mono, fontSize: 11.5, whiteSpace: "nowrap" };
const lsCellMuted = { ...lsCell, color: C.turf, fontSize: 10.5 };
const LANDSCAPE_ROWS = [
  { key: "gross", label: "Score", render: (h, m) => <ScoreBadgeFilled gross={m.perHole[h.number]?.gross} par={h.par} /> },
  { key: "rel", label: "+/-", render: (h, m) => fmtRel(m.perHole[h.number]?.rel) },
  { key: "net", label: "Net score", render: (h, m) => m.perHole[h.number]?.net ?? "—" },
  { key: "points", label: "Points", render: (h, m) => m.perHole[h.number]?.points ?? "—" },
  { key: "grossPts", label: "Gross pts", render: (h, m) => m.perHole[h.number]?.grossPts ?? "—" },
  { key: "putts", label: "Putts", render: (h, m) => m.perHole[h.number]?.putts ?? "—" },
  { key: "penalties", label: "Penalties", render: (h, m) => (m.perHole[h.number]?.penalties ? m.perHole[h.number].penalties : "—") },
  { key: "club", label: "Club", render: (h, m) => m.perHole[h.number]?.club || "—" },
  {
    key: "drive", label: "Drive", render: (h, m, distanceUnit) => {
      const d = m.perHole[h.number]?.drive;
      return d != null ? `${Math.round(displayDistance(d, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : "—";
    },
  },
];
function LandscapeScorecard({ round, players, courseHoles, distanceUnit, onOpenStats }) {
  const sorted = [...courseHoles].sort((a, b) => a.number - b.number);
  const chunks = chunkHoles(sorted, 9);
  const metricsByPid = {};
  round.playerIds.forEach((pid) => { metricsByPid[pid] = computePlayerHoleMetrics(round, pid, courseHoles); });
  if (!chunks.length) return null;
  return (
    <div style={{ display: "grid", gap: 16 }}>
      {chunks.map((chunk, ci) => {
        const label = chunks.length > 1 ? (ci === 0 ? "Out" : ci === 1 ? "In" : `Nine ${ci + 1}`) : null;
        const totalsKey = ci === 0 ? "out" : ci === 1 ? "in" : "full";
        const colCount = chunk.length + (label ? 3 : 1);
        return (
          <div key={ci} style={{ overflowX: "auto", minWidth: 0, border: `1px solid ${C.line}`, borderRadius: 8 }}>
            <table style={{ borderCollapse: "collapse", width: "100%", minWidth: "100%" }}>
              <thead>
                <tr>
                  <th style={{ ...lsTh, textAlign: "left", position: "sticky", left: 0 }}>Hole</th>
                  {chunk.map((h) => <th key={h.number} style={lsTh}>{h.number}</th>)}
                  {label && <th style={lsTh}>{label}</th>}
                  {label && <th style={lsTh}>Tot</th>}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td style={lsRowLabel}>Hcp</td>
                  {chunk.map((h) => <td key={h.number} style={lsCellMuted}>{h.strokeIndex ?? "—"}</td>)}
                  {label && <td style={lsCellMuted} />}
                  {label && <td style={lsCellMuted} />}
                </tr>
                <tr>
                  <td style={lsRowLabel}>Par</td>
                  {chunk.map((h) => <td key={h.number} style={lsCell}>{h.par}</td>)}
                  {label && <td style={{ ...lsCell, fontWeight: 700 }}>{chunk.reduce((sum, h) => sum + (Number(h.par) || 0), 0)}</td>}
                  {label && <td style={{ ...lsCell, fontWeight: 700 }}>{sorted.reduce((sum, h) => sum + (Number(h.par) || 0), 0)}</td>}
                </tr>
                {round.playerIds.map((pid) => {
                  const player = players.find((p) => p.id === pid);
                  const m = metricsByPid[pid];
                  const halfTotals = m.totals[totalsKey];
                  const fullTotals = m.totals.full;
                  return (
                    <React.Fragment key={pid}>
                      <tr>
                        <td colSpan={colCount} style={{ padding: "8px 8px 4px", background: C.paper2, position: "sticky", left: 0 }}>
                          <span style={{ fontFamily: serif, fontSize: 13, fontWeight: 700, color: C.fairway }}>{player?.name || "?"}</span>
                          <button
                            onClick={() => onOpenStats(pid)}
                            style={{ marginLeft: 10, background: C.fairway, color: C.white, border: "none", borderRadius: 4, padding: "2px 8px", fontFamily: sans, fontSize: 10.5, fontWeight: 700, cursor: "pointer" }}
                          >
                            📊 Stats
                          </button>
                        </td>
                      </tr>
                      {LANDSCAPE_ROWS.map((rd) => (
                        <tr key={rd.key}>
                          <td style={lsRowLabel}>{rd.label}</td>
                          {chunk.map((h) => <td key={h.number} style={lsCell}>{rd.render(h, m, distanceUnit)}</td>)}
                          {label && <td style={{ ...lsCell, fontWeight: 700 }}>{fmtTotal(rd.key, halfTotals)}</td>}
                          {label && <td style={{ ...lsCell, fontWeight: 700 }}>{fmtTotal(rd.key, fullTotals)}</td>}
                        </tr>
                      ))}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

function RoundDetailStroke({ round, players, course, courseHoles, distanceUnit }) {
  /* holds the pid whose Stats drawer is open, null = closed — same "one nullable state var,
     modal owns no visibility of its own" convention as PenaltyPickerModal/DriveMapModal use
     elsewhere in this file (19 Aug, Stats drawer). */
  const [statsFor, setStatsFor] = useState(null);
  /* Landscape gets the wide detail table (LandscapeScorecard) instead of the portrait compact
     scorecard — there's finally enough width for club/drive/putts/penalties per hole without
     forcing a horizontal scroll on every row (19 Aug, per the user's rotate-to-see-detail
     request). Same Stats-drawer modal either way, just triggered from a different button. */
  const orientation = useOrientation();
  if (orientation === "landscape") {
    return (
      <div style={{ minWidth: 0 }}>
        <LandscapeScorecard round={round} players={players} courseHoles={courseHoles} distanceUnit={distanceUnit} onOpenStats={setStatsFor} />
        {statsFor && (
          <StrokeRoundStatsModal
            round={round}
            player={players.find((p) => p.id === statsFor)}
            course={course}
            courseHoles={courseHoles}
            onClose={() => setStatsFor(null)}
          />
        )}
      </div>
    );
  }
  return (
    <div style={{ display: "grid", gap: 16 }}>
      {round.playerIds.map((pid) => {
        const player = players.find((p) => p.id === pid);
        const s = round.scores[pid];
        const stableford = computeStablefordTotal(round, pid, courseHoles);
        const relToPar = s?.gross != null && round.par ? s.gross - round.par : null;
        const relLabel = relToPar == null ? null : relToPar === 0 ? "E" : relToPar > 0 ? `+${relToPar}` : `${relToPar}`;
        return (
          <div key={pid} style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: 12, minWidth: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, marginBottom: 10 }}>
              <div style={{ fontFamily: serif, fontSize: 15, color: C.fairway }}>{player?.name || "?"}</div>
              {s?.gross != null && (
                <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexShrink: 0 }}>
                  <span style={{ fontFamily: serif, fontSize: 17, fontWeight: 700, color: C.ink }}>{s.gross}</span>
                  {relLabel && <span style={{ fontFamily: sans, fontSize: 12, fontWeight: 700, color: relToPar > 0 ? C.flag : relToPar < 0 ? C.fairway : C.turf }}>{relLabel}</span>}
                </div>
              )}
            </div>

            <CompactScorecard courseHoles={courseHoles} holesData={s?.holes || {}} />

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
              <div style={{ fontFamily: sans, fontSize: 11.5, color: C.turf }}>
                Gross <b style={{ color: C.ink }}>{s?.gross ?? "—"}</b> · Net <b style={{ color: C.ink }}>{s?.net ?? "—"}</b>
                {stableford != null && <> · <span style={{ color: C.brass }}>Stableford <b>{stableford}</b> pts</span></>}
              </div>
              <button
                onClick={() => setStatsFor(pid)}
                style={{
                  display: "flex", alignItems: "center", gap: 6, background: C.fairway, color: C.white, border: "none",
                  borderRadius: 6, padding: "7px 12px", fontFamily: sans, fontSize: 12, fontWeight: 700, letterSpacing: "0.02em", cursor: "pointer", flexShrink: 0,
                }}
              >
                📊 Stats
              </button>
            </div>
          </div>
        );
      })}

      {/* Remote players from a shared round (v1, stroke play only) — read-only, gross scores
          only. No net/handicap column here: this device has no reliable handicap data for
          someone else's account, so showing one would just be a guess dressed up as a number. */}
      {round.sharedPlayers && round.sharedPlayers.length > 0 && round.sharedPlayers.map((sp, i) => (
        <div key={`shared-${i}`} style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: 12, minWidth: 0, background: C.paper2 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, marginBottom: 10 }}>
            <div style={{ fontFamily: serif, fontSize: 15, color: C.fairway }}>{sp.displayName} <span style={{ fontFamily: sans, fontSize: 10.5, color: C.turf, fontWeight: 400 }}>(shared round)</span></div>
            {sp.gross != null && (
              <div style={{ fontFamily: serif, fontSize: 17, fontWeight: 700, color: C.ink }}>{sp.gross}</div>
            )}
          </div>
          <CompactScorecard courseHoles={courseHoles} holesData={sp.holes || {}} />
        </div>
      ))}

      {statsFor && (
        <StrokeRoundStatsModal
          round={round}
          player={players.find((p) => p.id === statsFor)}
          course={course}
          courseHoles={courseHoles}
          onClose={() => setStatsFor(null)}
        />
      )}
    </div>
  );
}

/* ---------- round Stats drawer (19 Aug) ----------
   A per-player slide-up drawer for a completed stroke-play round: headline totals (incl. the
   Stableford points/score-diff finally computed for real instead of just being talked about),
   a strokes-by-hole and putts-per-hole distribution, GIR/FIR/penalties, and the two shot-shape
   donuts (tee shots + par-3s) that were already being recorded via `shape` but never tallied
   into anything visual before now. Deliberately its own drawer rather than folding into the
   always-visible per-player card above — that card is a dense reference table you skim, this is
   a "how did I actually play" summary you open on purpose. Mirrors the approved mockup
   (linksman_stats_mockup.html) — own parchment/fairway-green look, not the reference screenshots
   it was inspired by. Approach-shot direction (par 4/5) is intentionally left as a caveat, not a
   chart: unlike tee shots and par-3s, there's no data captured for it yet (would need a new
   "how'd the approach finish" step in the live-scoring flow) — out of scope for this round of
   work, called out explicitly rather than faked with placeholder numbers. */
const statsTileStyle = { background: C.white, border: `1px solid ${C.line}`, borderRadius: 8, padding: "10px 6px", textAlign: "center" };
const statsMiniStatStyle = { background: C.white, border: `1px solid ${C.line}`, borderRadius: 8, padding: 12 };
const statsSectionLabelStyle = { fontFamily: sans, fontSize: 10.5, textTransform: "uppercase", letterSpacing: "0.07em", color: C.turf, margin: "18px 0 10px" };
const statsCaveatStyle = { fontFamily: sans, fontSize: 10.5, color: C.turf, lineHeight: 1.5, background: C.paper2, borderRadius: 6, padding: "8px 10px", marginBottom: 20 };

function StatBarChart({ rows }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <div style={{ marginBottom: 24 }}>
      {rows.map((r) => (
        <div key={r.label} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 7 }}>
          <div style={{ width: 56, flexShrink: 0, fontFamily: sans, fontSize: 11, color: C.ink, textAlign: "right" }}>{r.label}</div>
          <div style={{ flex: 1, background: C.paper2, borderRadius: 4, height: 16, position: "relative", overflow: "hidden" }}>
            <div style={{
              height: "100%", borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "flex-end",
              paddingRight: 6, width: `${(100 * r.count) / max}%`, background: r.color,
            }}>
              {r.count > 0 && <span style={{ fontFamily: sans, fontSize: 10.5, fontWeight: 700, color: C.white }}>{r.count}</span>}
            </div>
          </div>
          <div style={{ width: 20, flexShrink: 0, fontFamily: sans, fontSize: 11, fontWeight: 700, color: C.ink }}>{r.count}</div>
        </div>
      ))}
    </div>
  );
}

/* Generic donut for a shape/direction breakdown — `segments` is [{label, value, color}, ...].
   Uses the same stroke-dasharray/dashoffset trick as the mockup (r=15.9 makes the circle's
   circumference ≈100, so percentages map ~1:1 to dash lengths), but computed from real counts
   instead of hand-picked numbers, walking cumulative offset so any number of non-zero segments
   lines up correctly (unlike the mockup's hardcoded 3/4/5-segment versions). */
function StatDonut({ segments, centerValue, centerLabel }) {
  const total = segments.reduce((sum, seg) => sum + seg.value, 0);
  if (!total) return null;
  let cumulative = 0;
  const arcs = segments.filter((s) => s.value > 0).map((seg) => {
    const pct = (100 * seg.value) / total;
    const offset = 25 - cumulative;
    cumulative += pct;
    return { ...seg, pct, offset };
  });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 20, marginBottom: 10 }}>
      <svg width={100} height={100} viewBox="0 0 42 42">
        <circle cx="21" cy="21" r="15.9" fill="transparent" stroke={C.paper2} strokeWidth="6" />
        {arcs.map((a, i) => (
          <circle key={i} cx="21" cy="21" r="15.9" fill="transparent" stroke={a.color} strokeWidth="6"
            strokeDasharray={`${a.pct} ${100 - a.pct}`} strokeDashoffset={a.offset} transform="rotate(-90 21 21)" />
        ))}
        <text x="21" y="19.5" textAnchor="middle" fontFamily={serif} fontSize="6.5" fontWeight="700" fill={C.ink}>{centerValue}</text>
        <text x="21" y="25.5" textAnchor="middle" fontFamily={sans} fontSize="3" fill={C.turf}>{centerLabel}</text>
      </svg>
      <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
        {segments.map((seg) => (
          <div key={seg.label} style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: sans, fontSize: 12 }}>
            <span style={{ width: 9, height: 9, borderRadius: "50%", background: seg.color, flexShrink: 0 }} />
            {seg.label}
            <b style={{ marginLeft: "auto", paddingLeft: 10 }}>{Math.round((100 * seg.value) / total)}%</b>
          </div>
        ))}
      </div>
    </div>
  );
}

function StrokeRoundStatsModal({ round, player, course, courseHoles, onClose }) {
  const pid = player?.id;
  const s = round.scores[pid] || {};
  const stats = computeRoundStats(round, pid, courseHoles);
  const stableford = computeStablefordTotal(round, pid, courseHoles);
  const scoreDiff = computeScoreDifferential(round, pid, course);

  const strokeRows = [
    { label: "Eagle", count: stats.strokesByType.eagle, color: C.gold },
    { label: "Birdie", count: stats.strokesByType.birdie, color: C.fairway },
    { label: "Par", count: stats.strokesByType.par, color: C.turfLight },
    { label: "Bogey", count: stats.strokesByType.bogey, color: C.brass },
    { label: "Dbl+", count: stats.strokesByType.dbl, color: C.flag },
    { label: "Worse", count: stats.strokesByType.worse, color: C.fairwayDark },
  ];
  const puttRows = [
    { label: "0 putts", count: stats.puttsDist["0"], color: C.gold },
    { label: "1 putt", count: stats.puttsDist["1"], color: C.fairway },
    { label: "2 putts", count: stats.puttsDist["2"], color: C.turfLight },
    { label: "3 putts", count: stats.puttsDist["3"], color: C.brass },
    { label: "4+ putts", count: stats.puttsDist["4+"], color: C.flag },
  ];
  const teeSegments = [
    { label: "Fairway", value: stats.shapeCounts.fairway || 0, color: C.turf },
    { label: "Left", value: stats.shapeCounts.left || 0, color: C.flag },
    { label: "Right", value: stats.shapeCounts.right || 0, color: C.brass },
  ];
  const teeTotal = teeSegments.reduce((sum, x) => sum + x.value, 0);
  const par3Segments = [
    { label: "Green", value: stats.par3ShapeCounts.green || 0, color: C.turf },
    { label: "Long", value: stats.par3ShapeCounts.long || 0, color: C.team2 },
    { label: "Left", value: stats.par3ShapeCounts.left || 0, color: C.flag },
    { label: "Right", value: stats.par3ShapeCounts.right || 0, color: C.brass },
    { label: "Short", value: stats.par3ShapeCounts.short || 0, color: C.turfLight },
  ];
  const par3Total = par3Segments.reduce((sum, x) => sum + x.value, 0);

  /* Lock the page behind the drawer while it's open (19 Aug fix) — a `position: fixed` overlay
     doesn't stop the underlying page from still being scrollable on mobile (iOS Safari in
     particular happily scrolls content behind a fixed layer via touch), so without this the
     History list behind the drawer visibly moves as you scroll the stats. Restores whatever
     overflow value was already on body (rather than assuming "") so this can't clobber some
     other feature that also touches body overflow. */
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prevOverflow; };
  }, []);

  return (
    <div
      style={{ position: "fixed", inset: 0, background: "rgba(21,42,32,.45)", zIndex: 1200, display: "flex", alignItems: "flex-end", justifyContent: "center", overflow: "hidden" }}
      onClick={onClose}
    >
      <div
        style={{ width: "100%", maxWidth: 440, maxHeight: "88vh", overflowY: "auto", overflowX: "hidden", background: C.paper, borderRadius: "16px 16px 0 0", boxShadow: "0 -8px 24px rgba(0,0,0,.25)", boxSizing: "border-box" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ width: 36, height: 4, background: C.line, borderRadius: 3, margin: "10px auto 4px" }} />
        <div style={{ padding: "4px 18px 14px", borderBottom: `1px solid ${C.paper2}` }}>
          <div style={{ fontFamily: serif, fontSize: 18, fontWeight: 700, color: C.fairway }}>{player?.name || "?"}</div>
          <div style={{ fontFamily: sans, fontSize: 11.5, color: C.turf, marginTop: 2 }}>{round.courseName} · Stroke Play · {round.date}</div>
        </div>
        <div style={{ padding: "16px 18px 28px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8, marginBottom: 22 }}>
            <div style={statsTileStyle}>
              <div style={{ fontFamily: serif, fontSize: 19, fontWeight: 700, color: C.fairway }}>{s.gross ?? "—"}</div>
              <div style={{ fontFamily: sans, fontSize: 9.5, textTransform: "uppercase", letterSpacing: "0.04em", color: C.turf, marginTop: 3 }}>Gross</div>
            </div>
            <div style={statsTileStyle}>
              <div style={{ fontFamily: serif, fontSize: 19, fontWeight: 700, color: C.fairway }}>{s.net ?? "—"}</div>
              <div style={{ fontFamily: sans, fontSize: 9.5, textTransform: "uppercase", letterSpacing: "0.04em", color: C.turf, marginTop: 3 }}>Net (CH {s.courseHandicap ?? "—"})</div>
            </div>
            <div style={statsTileStyle}>
              <div style={{ fontFamily: serif, fontSize: 19, fontWeight: 700, color: C.brass }}>{stableford ?? "—"}</div>
              <div style={{ fontFamily: sans, fontSize: 9.5, textTransform: "uppercase", letterSpacing: "0.04em", color: C.turf, marginTop: 3 }}>Stableford pts</div>
            </div>
            <div style={statsTileStyle}>
              <div style={{ fontFamily: serif, fontSize: 19, fontWeight: 700, color: C.fairway }}>{scoreDiff != null ? scoreDiff.toFixed(1) : "—"}</div>
              <div style={{ fontFamily: sans, fontSize: 9.5, textTransform: "uppercase", letterSpacing: "0.04em", color: C.turf, marginTop: 3 }}>Score diff</div>
            </div>
          </div>

          <div style={statsSectionLabelStyle}>Strokes by hole</div>
          <StatBarChart rows={strokeRows} />

          <div style={statsSectionLabelStyle}>Putts per hole</div>
          <StatBarChart rows={puttRows} />

          <div style={statsSectionLabelStyle}>Accuracy</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 24 }}>
            <div style={statsMiniStatStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <span style={{ fontFamily: serif, fontSize: 20, fontWeight: 700, color: C.fairway }}>{stats.gir != null ? `${stats.gir}%` : "—"}</span>
                <span style={{ fontFamily: sans, fontSize: 10.5, color: C.turf }}>{stats.girHit}/{stats.girAttempts}</span>
              </div>
              <div style={{ fontFamily: sans, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginTop: 6 }}>Greens in reg.</div>
              <div style={{ background: C.paper2, borderRadius: 3, height: 5, marginTop: 8, overflow: "hidden" }}>
                <div style={{ height: "100%", background: C.fairway, borderRadius: 3, width: `${stats.gir || 0}%` }} />
              </div>
            </div>
            <div style={statsMiniStatStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <span style={{ fontFamily: serif, fontSize: 20, fontWeight: 700, color: C.fairway }}>{stats.fir != null ? `${stats.fir}%` : "—"}</span>
                <span style={{ fontFamily: sans, fontSize: 10.5, color: C.turf }}>{stats.firHit}/{stats.firAttempts}</span>
              </div>
              <div style={{ fontFamily: sans, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginTop: 6 }}>Fairways hit</div>
              <div style={{ background: C.paper2, borderRadius: 3, height: 5, marginTop: 8, overflow: "hidden" }}>
                <div style={{ height: "100%", background: C.fairway, borderRadius: 3, width: `${stats.fir || 0}%` }} />
              </div>
            </div>
            <div style={statsMiniStatStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <span style={{ fontFamily: serif, fontSize: 20, fontWeight: 700, color: C.ink }}>{stats.penaltyCount}</span>
                <span style={{ fontFamily: sans, fontSize: 10.5, color: C.turf }}>{stats.penaltyCount === 1 ? "stroke" : "strokes"}</span>
              </div>
              <div style={{ fontFamily: sans, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginTop: 6 }}>Penalties</div>
              <div style={{ background: C.paper2, borderRadius: 3, height: 5, marginTop: 8, overflow: "hidden" }}>
                <div style={{ height: "100%", background: C.flag, borderRadius: 3, width: `${Math.min(100, stats.penaltyCount * 15)}%` }} />
              </div>
            </div>
            <div style={{ ...statsMiniStatStyle, borderStyle: "dashed", opacity: 0.55 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <span style={{ fontFamily: serif, fontSize: 13, fontWeight: 700, color: C.turf }}>—</span>
                <span style={{ fontFamily: sans, fontSize: 10.5, color: C.turf }}>soon</span>
              </div>
              <div style={{ fontFamily: sans, fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", color: C.turf, marginTop: 6 }}>Sand shots</div>
            </div>
          </div>

          <div style={statsSectionLabelStyle}>Tee shot direction (par 4/5)</div>
          {teeTotal > 0
            ? <StatDonut segments={teeSegments} centerValue={teeTotal} centerLabel="drives" />
            : <div style={statsCaveatStyle}>No tee-shot direction recorded for this round yet.</div>}

          <div style={statsSectionLabelStyle}>Par-3 tee shot direction</div>
          {par3Total > 0
            ? <StatDonut segments={par3Segments} centerValue={par3Total} centerLabel="par-3s" />
            : <div style={statsCaveatStyle}>No par-3 tee shots recorded for this round yet.</div>}

          <div style={statsSectionLabelStyle}>Approach shot direction (par 4/5)</div>
          <div style={statsCaveatStyle}>
            Not tracked yet — needs a new "how'd the approach finish" capture step for par‑4/5 (Long/Left/Right/Short), the same idea as the Long/Green/Left/Right/Short picker par‑3 tee shots already use. Once in, this chart also gives a true GIR flag for par‑4/5 instead of today's inferred one.
          </div>

          <button style={{ ...btnGhost, width: "100%", marginTop: 8, boxSizing: "border-box" }} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

/* One team's block in the Better Ball round detail — pulled out to its own component (15 Aug)
   so the "More stats" panel below can hold its own open/closed state per team. */
function BBTeamHistoryBlock({ team, ti, players, courseHoles, distanceUnit }) {
  const [showMoreStats, setShowMoreStats] = useState(false);
  const pA = players.find((p) => p.id === team.playerIds[0]);
  const pB = players.find((p) => p.id === team.playerIds[1]);
  const color = ti === 0 ? C.team1 : C.team2;
  const nameA = pA?.name || "A", nameB = pB?.name || "B";
  const usage = bbPlayerUsageStats(team.holeDetails);
  const advanced = bbAdvancedStats(team.holeDetails, courseHoles);
  const puttKeys = ["0", "1", "2", "3", "4", "5+"];
  return (
    <div>
      <div style={{ fontFamily: serif, fontSize: 15, color, marginBottom: 6 }}>
        {team.name} — {pA?.name} & {pB?.name} — Total <b>{team.total}</b>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ borderCollapse: "collapse", tableLayout: "fixed", fontFamily: mono, fontSize: 12, width: "100%" }}>
          <colgroup>
            <col style={{ width: "12%" }} />
            <col style={{ width: "42%" }} />
            <col style={{ width: "28%" }} />
            <col style={{ width: "18%" }} />
          </colgroup>
          <thead><tr><th style={bbThStyle}>Hole</th><th style={bbThStyle}>Shots played from</th><th style={bbThStyle}>Putts</th><th style={bbThStyle}>Score</th></tr></thead>
          <tbody>
            {Object.keys(team.holeScores).map((hn) => {
              const detail = team.holeDetails?.[hn];
              /* a hole-out/chip-in is a legitimate 0-putt entry, so this can't use "|| 99" —
                 that would silently replace a real 0 with 99 (15 Aug fix). */
              const ownA = detail?.ownPutts?.A, ownB = detail?.ownPutts?.B;
              const ownPuttsValid = ownA !== "" && ownA != null && ownB !== "" && ownB != null;
              const putts = detail?.puttMode === "better" ? detail.betterPutts
                : detail?.puttMode === "own" && ownPuttsValid ? Math.min(Number(ownA), Number(ownB))
                : null;
              /* whose ball actually reached the green this hole — the last recorded shot
                 round's own continueWith (see BetterBallHoleCard's identical on-green
                 banner, 14 Aug) — surfaced here too since the user reported it "nowhere...
                 indicates" this in the history, only in scoring. Only meaningful once the
                 hole was actually finished through the on-green flow (puttMode set). */
              const lastRnd = detail?.rounds?.[detail.rounds.length - 1];
              const onGreenWho = detail?.puttMode && lastRnd ? lastRnd.continueWith : null;
              const onGreenName = onGreenWho === "A" ? pA?.name : onGreenWho === "B" ? pB?.name : null;
              /* who "scored the point" for the hole — a straight comparison of both players'
                 putt counts, now that both are always collected regardless of puttMode (15 Aug
                 follow-up request). Only shown once both counts are actually present — older
                 rounds saved before that change may only have one side filled in. */
              const puttNumA = detail?.ownPutts?.A !== "" && detail?.ownPutts?.A != null ? Number(detail.ownPutts.A) : null;
              const puttNumB = detail?.ownPutts?.B !== "" && detail?.ownPutts?.B != null ? Number(detail.ownPutts.B) : null;
              const pointWinnerLabel = puttNumA != null && puttNumB != null
                ? (puttNumA < puttNumB ? nameA : puttNumB < puttNumA ? nameB : "Tie")
                : null;
              return (
                <tr key={hn}>
                  <td style={bbTdStyle}>{hn}</td>
                  <td style={{ ...bbTdStyle, display: "flex", flexWrap: "wrap", gap: 2 }}>
                    {detail?.rounds?.map((rnd, ri) => {
                      const who = rnd.continueWith === "A" ? (pA?.name || "A") : rnd.continueWith === "B" ? (pB?.name || "B") : "—";
                      let shape = null, driveYd = null, club = null, penalty = null;
                      if (ri === 0) {
                        shape = rnd.continueWith === "A" ? rnd.shapeA : rnd.continueWith === "B" ? rnd.shapeB : null;
                        driveYd = rnd.continueWith === "A" ? rnd.driveYardsA : rnd.continueWith === "B" ? rnd.driveYardsB : null;
                        club = rnd.continueWith === "A" ? rnd.clubA : rnd.continueWith === "B" ? rnd.clubB : null;
                        penalty = rnd.continueWith === "A" ? rnd.penaltyA : rnd.continueWith === "B" ? rnd.penaltyB : null;
                      } else {
                        driveYd = rnd.shotYards ?? null;
                        club = rnd.club ?? null;
                        penalty = rnd.penalty ?? null;
                      }
                      const extra = [club, driveYd ? `${Math.round(displayDistance(driveYd, distanceUnit))}${distanceUnit === "m" ? "m" : "y"}` : null, penalty ? `⚠${penalty}` : null].filter(Boolean).join(", ");
                      const label = extra ? `${who} (${extra})` : who;
                      return <ShotChip key={ri} label={label} colorKey={shape} />;
                    })}
                    {onGreenName && (
                      <span style={{
                        display: "inline-block", padding: "1px 5px", margin: "1px 2px 1px 0", borderRadius: 4,
                        fontSize: 10, fontFamily: sans, fontWeight: 700, color: C.white, background: C.fairway,
                        maxWidth: "100%", overflowWrap: "break-word",
                      }}>
                        ⛳ {onGreenName}
                      </span>
                    )}
                  </td>
                  <td style={bbTdStyle}>
                    {putts ?? "—"}
                    {detail?.puttMode === "better" && (
                      <div style={{ fontSize: 9.5, fontFamily: sans, color: C.turf, fontWeight: 700, lineHeight: 1.3 }}>
                        better ball{onGreenName ? ` (${onGreenName}'s)` : ""}
                      </div>
                    )}
                    {detail?.puttMode === "own" && (
                      <div style={{ fontSize: 9.5, fontFamily: sans, color: C.turf, fontWeight: 700, lineHeight: 1.3 }}>
                        own: {pA?.name || "A"} {detail.ownPutts?.A ?? "—"} · {pB?.name || "B"} {detail.ownPutts?.B ?? "—"}
                      </div>
                    )}
                    {pointWinnerLabel && (
                      <div style={{ fontSize: 9.5, fontFamily: sans, color: C.ink, fontWeight: 700, lineHeight: 1.3, marginTop: 1 }}>
                        Point: {pointWinnerLabel}
                      </div>
                    )}
                  </td>
                  <td style={bbTdStyle}>{team.holeScores[hn] ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 4 }}>
        Chip color: <span style={{ color: C.turf, fontWeight: 700 }}>green = fairway/on green</span>, <span style={{ color: C.flag, fontWeight: 700 }}>red = left</span>, <span style={{ color: C.brass, fontWeight: 700 }}>amber = right</span>, <span style={{ color: C.team2, fontWeight: 700 }}>brown = long (par 3)</span>, <span style={{ color: C.turfLight, fontWeight: 700 }}>light green = short (par 3)</span> (based on that hole's drive)
      </div>
      <div style={{ fontFamily: sans, fontSize: 12, color: C.ink, marginTop: 10, display: "grid", gap: 3, background: C.paper2, border: `1px solid ${C.line}`, borderRadius: 6, padding: "8px 10px" }}>
        <div style={{ fontSize: 10, fontFamily: sans, color: C.turf, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 1 }}>Ball usage &amp; shots</div>
        <div>Off the green — ball used: <b>{nameA} {usage.offGreen.A}</b> · <b>{nameB} {usage.offGreen.B}</b></div>
        <div>On the green — ball used: <b>{nameA} {usage.onGreen.A}</b> · <b>{nameB} {usage.onGreen.B}</b></div>
        <div>Total shots: <b>{nameA} {usage.shots.A}</b> · <b>{nameB} {usage.shots.B}</b></div>
      </div>
      <button style={{ ...btnGhost, fontSize: 12, padding: "6px 12px", marginTop: 8 }} onClick={() => setShowMoreStats((v) => !v)}>
        {showMoreStats ? "Hide stats ↑" : "More stats →"}
      </button>
      {showMoreStats && (
        <div style={{ fontFamily: sans, fontSize: 12, color: C.ink, marginTop: 8, display: "grid", gap: 10, background: C.paper2, border: `1px solid ${C.line}`, borderRadius: 6, padding: "8px 10px" }}>
          <div>
            <div style={{ fontSize: 10, fontFamily: sans, color: C.turf, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 3 }}>Fairways / greens hit off the tee</div>
            <div>{nameA}: <b>{advanced.fairways.A.hit}/{advanced.fairways.A.attempts}</b> &nbsp;·&nbsp; {nameB}: <b>{advanced.fairways.B.hit}/{advanced.fairways.B.attempts}</b></div>
          </div>
          <div>
            <div style={{ fontSize: 10, fontFamily: sans, color: C.turf, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 3 }}>Putting</div>
            {["A", "B"].map((who) => {
              const name = who === "A" ? nameA : nameB;
              const dist = advanced.putts[who];
              const anyPutts = puttKeys.some((k) => dist[k]);
              return (
                <div key={who} style={{ marginBottom: 2 }}>
                  {name}: {anyPutts ? puttKeys.filter((k) => dist[k]).map((k) => `${k === "0" ? "hole-out" : `${k}-putt`} ×${dist[k]}`).join("  ·  ") : "no putts recorded"}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function RoundDetailBetterBall({ round, players, courseHoles, distanceUnit }) {
  return (
    <div style={{ display: "grid", gap: 18 }}>
      {round.teams.map((team, ti) => (
        <BBTeamHistoryBlock key={ti} team={team} ti={ti} players={players} courseHoles={courseHoles} distanceUnit={distanceUnit} />
      ))}
    </div>
  );
}


function HistoryTab({ rounds, players, courses, distanceUnit }) {
  const [open, setOpen] = useState(null);
  if (rounds.length === 0) return <div style={emptyStyle}>No rounds recorded yet. Play a round to see it here.</div>;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {rounds.map((r) => {
        const isOpen = open === r.id;
        const isBB = r.format === "betterball";
        const course = courses.find((c) => c.id === r.courseId);
        return (
          <div key={r.id} style={cardStyle}>
            <div style={{ display: "flex", justifyContent: "space-between", cursor: "pointer" }} onClick={() => setOpen(isOpen ? null : r.id)}>
              <div style={{ fontFamily: serif, fontSize: 16, color: C.fairway }}>{r.courseName} {isBB && <span style={{ fontSize: 11, color: C.brass, fontFamily: sans }}>· Better Ball</span>}</div>
              <div style={{ fontFamily: mono, fontSize: 13, color: C.turf }}>{r.date}</div>
            </div>
            <div style={{ fontFamily: sans, fontSize: 12, color: C.turf, marginTop: 4 }}>
              {isBB
                ? r.teams.map((t) => `${t.name} (${t.playerIds.map((pid) => players.find((p) => p.id === pid)?.name || "?").join(" & ")}): ${t.total}`).join("  ·  ")
                : r.playerIds.map((pid) => {
                    const p = players.find((x) => x.id === pid);
                    const s = r.scores[pid];
                    return `${p?.name || "?"}: ${s?.gross ?? "—"} gross / ${s?.net ?? "—"} net`;
                  }).join("  ·  ")}
            </div>
            {isOpen && (
              <div style={{ marginTop: 10, borderTop: `1px solid ${C.line}`, paddingTop: 10 }}>
                {isBB
                  ? <RoundDetailBetterBall round={r} players={players} courseHoles={course?.holes || []} distanceUnit={distanceUnit} />
                  : <RoundDetailStroke round={r} players={players} course={course} courseHoles={course?.holes || []} distanceUnit={distanceUnit} />}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ================= APP ================= */
/* Login/create-account screen (25 Sep) — shown instead of the main app whenever nobody's
   logged in yet. Talks directly to register.php/login.php; onAuthed hands the resulting
   {token, user} back up to App(), which is responsible for saving it and syncing data. */
function AuthGate({ onAuthed }) {
  // "forgot" (25 Sep) sits alongside login/register but isn't one of the tab
  // buttons above the form — it's reached via the "Forgot password?" link
  // under the password field in login mode, and returns to "login" via its
  // own "‹ Back to log in" link, same pattern PenaltyPickerModal etc. use
  // for a "this isn't really a peer option" sub-screen.
  const [mode, setMode] = useState("login"); // "login" | "register" | "forgot"
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [forgotSent, setForgotSent] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError("");
    if (!email.trim() || !password) { setError("Email and password are required."); return; }
    if (mode === "register" && !name.trim()) { setError("Please enter your name."); return; }
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/${mode === "login" ? "login.php" : "register.php"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "login" ? { email, password } : { email, password, name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body?.error || "Something went wrong — please try again.");
        setBusy(false);
        return;
      }
      onAuthed(body.token, body.user);
    } catch (e2) {
      setError("Couldn't reach the server. Check your connection and try again.");
      setBusy(false);
    }
  }

  async function submitForgot(e) {
    e.preventDefault();
    setError("");
    if (!email.trim()) { setError("Please enter your email."); return; }
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/forgot-password.php`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      // forgot-password.php always responds 200 with the same generic
      // message (see its own comments) — this isn't skipping error handling,
      // there's genuinely no error case to distinguish here on purpose.
      await res.json().catch(() => ({}));
      setForgotSent(true);
      setBusy(false);
    } catch (e2) {
      setError("Couldn't reach the server. Check your connection and try again.");
      setBusy(false);
    }
  }

  function backToLogin() {
    setMode("login");
    setError("");
    setForgotSent(false);
  }

  return (
    <div style={{ minHeight: "100vh", background: C.paper, fontFamily: sans, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div style={{ width: "100%", maxWidth: 360 }}>
        <div style={{ textAlign: "center", marginBottom: 22 }}>
          <div style={{ fontFamily: serif, fontSize: 30, color: C.fairway }}>Linksman</div>
          <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginTop: 2 }}>
            {mode === "forgot" ? "Reset your password" : "Sign in to sync your rounds across devices"}
          </div>
        </div>

        {mode !== "forgot" && (
          <div style={{ display: "flex", gap: 2, background: C.paper2, borderRadius: 6, padding: 3, marginBottom: 18 }}>
            {[["login", "Log in"], ["register", "Create account"]].map(([key, label]) => (
              <button
                key={key}
                onClick={() => { setMode(key); setError(""); }}
                style={{
                  flex: 1, fontFamily: sans, fontSize: 13.5, fontWeight: 700, padding: "9px 8px", borderRadius: 5, border: "none", cursor: "pointer",
                  background: mode === key ? C.white : "transparent",
                  color: mode === key ? C.fairway : C.turf,
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {mode === "forgot" ? (
          forgotSent ? (
            <div style={{ display: "grid", gap: 14 }}>
              <div style={{ fontFamily: sans, fontSize: 13.5, color: C.ink, background: C.paper2, border: `1px solid ${C.line}`, borderRadius: 6, padding: "12px 14px", lineHeight: 1.4 }}>
                If an account exists for <b>{email}</b>, a reset link has been sent — check your inbox (and spam folder). The link is valid for 1 hour.
              </div>
              <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={backToLogin}>‹ Back to log in</button>
            </div>
          ) : (
            <form onSubmit={submitForgot} style={{ display: "grid", gap: 10 }}>
              <div style={{ fontFamily: sans, fontSize: 12.5, color: C.turf, marginBottom: 2 }}>Enter your account email and we'll send you a link to set a new password.</div>
              <input style={inputStyle} type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
              {error && (
                <div style={{ fontFamily: sans, fontSize: 13, color: C.flag, background: "rgba(178,58,46,0.08)", border: `1px solid ${C.flag}`, borderRadius: 5, padding: "8px 10px" }}>{error}</div>
              )}
              <button type="submit" disabled={busy} style={{ ...btnPrimary, width: "100%", boxSizing: "border-box", marginTop: 4 }}>
                {busy ? "Please wait…" : "Send reset link"}
              </button>
              <button type="button" style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={backToLogin}>‹ Back to log in</button>
            </form>
          )
        ) : (
          <form onSubmit={submit} style={{ display: "grid", gap: 10 }}>
            {mode === "register" && (
              <input style={inputStyle} placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            )}
            <input style={inputStyle} type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
            <input style={inputStyle} type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} />
            {mode === "register" && (
              <div style={{ fontFamily: sans, fontSize: 11.5, color: C.turf }}>At least 8 characters.</div>
            )}
            {mode === "login" && (
              <button
                type="button"
                onClick={() => { setMode("forgot"); setError(""); }}
                style={{ background: "none", border: "none", padding: 0, fontFamily: sans, fontSize: 12.5, color: C.turf, textDecoration: "underline", cursor: "pointer", justifySelf: "start" }}
              >
                Forgot password?
              </button>
            )}
            {error && (
              <div style={{ fontFamily: sans, fontSize: 13, color: C.flag, background: "rgba(178,58,46,0.08)", border: `1px solid ${C.flag}`, borderRadius: 5, padding: "8px 10px" }}>{error}</div>
            )}
            <button type="submit" disabled={busy} style={{ ...btnPrimary, width: "100%", boxSizing: "border-box", marginTop: 4 }}>
              {busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/* Shown instead of AuthGate/the main app whenever the page loads with a
   ?reset_token=... in the URL (see App()'s resetToken state and the emailed
   link built in forgot-password.php). Submitting hands back {token, user}
   exactly like AuthGate's onAuthed does, so App() can treat "reset a
   password" and "log in" identically from that point on — reset-password.php
   already logs the account in with the new password as part of resetting it. */
function ResetPasswordScreen({ token, onDone }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e) {
    e.preventDefault();
    setError("");
    if (password.length < 8) { setError("Password must be at least 8 characters."); return; }
    if (password !== confirm) { setError("Passwords don't match."); return; }
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/reset-password.php`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body?.error || "Something went wrong — please try again.");
        setBusy(false);
        return;
      }
      // drop ?reset_token=... from the address bar so refreshing (or someone
      // finding this link again in browser history) doesn't reopen this
      // screen — the token is single-use server-side anyway, but there's no
      // reason to leave it sitting in the URL once it's been spent
      window.history.replaceState({}, "", window.location.pathname);
      onDone(body.token, body.user);
    } catch (e2) {
      setError("Couldn't reach the server. Check your connection and try again.");
      setBusy(false);
    }
  }

  return (
    <div style={{ minHeight: "100vh", background: C.paper, fontFamily: sans, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div style={{ width: "100%", maxWidth: 360 }}>
        <div style={{ textAlign: "center", marginBottom: 22 }}>
          <div style={{ fontFamily: serif, fontSize: 30, color: C.fairway }}>Linksman</div>
          <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginTop: 2 }}>Choose a new password</div>
        </div>
        <form onSubmit={submit} style={{ display: "grid", gap: 10 }}>
          <input style={inputStyle} type="password" placeholder="New password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          <input style={inputStyle} type="password" placeholder="Confirm new password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          <div style={{ fontFamily: sans, fontSize: 11.5, color: C.turf }}>At least 8 characters.</div>
          {error && (
            <div style={{ fontFamily: sans, fontSize: 13, color: C.flag, background: "rgba(178,58,46,0.08)", border: `1px solid ${C.flag}`, borderRadius: 5, padding: "8px 10px" }}>{error}</div>
          )}
          <button type="submit" disabled={busy} style={{ ...btnPrimary, width: "100%", boxSizing: "border-box", marginTop: 4 }}>
            {busy ? "Please wait…" : "Set new password"}
          </button>
        </form>
      </div>
    </div>
  );
}

/* Small account panel (25 Sep) — opened from the header's account chip once logged in.
   Shows who's signed in, offers to log out, and (15 Dec) a "Data" section with two account-wide
   data-maintenance actions: exporting round data as a JSON backup, and clearing just the cached
   OpenStreetMap course lookups (golf:osmHoleCache) without touching rounds/players/courses/
   settings at all. Both grew out of a real request after offline-import troubleshooting made it
   obvious there was no safe way to do either (the only prior option was clearing the browser's
   entire site data, which would have wiped round history too). */
function AccountModal({ user, onClose, onLogout, onExportRounds, onClearCourseCache, courses, authTokenRef, onPullFromServer }) {
  const [cacheClearedAt, setCacheClearedAt] = useState(null);
  function handleClearCache() {
    onClearCourseCache();
    setCacheClearedAt(Date.now());
  }

  /* 21 Dec -- "sync diagnostics": read-only, local-only until the button below is pressed.
     Shows what THIS device currently has locally (from the courses prop + the pending-sync
     outbox) next to, on demand, what the server itself reports — see fetchServerSnapshot. */
  const [pending, setPending] = useState(() => loadKey(PENDING_SYNC_KEY, {}));
  const [serverState, setServerState] = useState({ status: "idle" }); // idle | loading | ok | error
  async function handleCheckServer() {
    const token = authTokenRef?.current;
    if (!token) { setServerState({ status: "error", message: "Not logged in." }); return; }
    setServerState({ status: "loading" });
    setPending(loadKey(PENDING_SYNC_KEY, {})); // refresh local pending view at the same time
    try {
      const data = await fetchServerSnapshot(token);
      setServerState({ status: "ok", data });
    } catch (e) {
      setServerState({ status: "error", message: e?.message || "Request failed." });
    }
  }
  const localCourseNames = (courses || []).map((c) => c?.name || "(unnamed)");
  const pendingKeys = Object.keys(pending || {});
  const serverCourses = serverState.status === "ok" ? (serverState.data?.courses || []) : null;
  const serverCourseNames = Array.isArray(serverCourses) ? serverCourses.map((c) => c?.name || "(unnamed)") : [];

  /* 21 Dec -- a real, WRITING pull, as opposed to handleCheckServer above (read-only). Added after
     both of the app's existing automatic triggers (the cold-mount sync, and the visibilitychange
     resync added the same day) failed to actually restore a course the server confirmed it has —
     needed a way to test syncWithServer's own pull logic directly, on demand, independent of
     whether either lifecycle event was even firing as expected on this phone/browser. Doubles as a
     real manual recovery option for the user regardless of what the root cause turns out to be. */
  const [pullState, setPullState] = useState({ status: "idle" }); // idle | loading | ok | mismatch | error
  async function handlePullNow() {
    setPullState({ status: "loading" });
    const result = await onPullFromServer();
    if (result.ok) {
      setPending(loadKey(PENDING_SYNC_KEY, {}));
      setPullState({ status: "ok", at: Date.now() });
    } else if (result.notLoggedIn) {
      setPullState({ status: "error", message: "Not logged in." });
    } else if (result.status === 401) {
      setPullState({ status: "error", message: "Session expired — logged out." });
    } else {
      setPullState({ status: "error", message: "Couldn't reach the server — check your connection and try again." });
    }
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(20,20,16,0.55)", zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }} onClick={onClose}>
      <div style={{ background: C.paper, borderRadius: 10, padding: 20, width: "100%", maxWidth: 300 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontFamily: serif, fontSize: 17, color: C.fairway, marginBottom: 2 }}>{user?.name || "Account"}</div>
        <div style={{ fontFamily: sans, fontSize: 13, color: C.turf, marginBottom: 16, overflowWrap: "anywhere" }}>{user?.email}</div>

        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 6 }}>Data</div>
        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={onExportRounds}>⬇ Export round data</button>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 6, marginBottom: 14 }}>
          Downloads a .json backup of your rounds, players, courses and settings.
        </div>

        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={handleClearCache}>🗄 Clear course cache</button>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 6, marginBottom: 16 }}>
          {cacheClearedAt
            ? "✓ Cleared — course lookups will re-check OpenStreetMap next time, just like the first time you ever looked each one up. Your rounds, players and saved courses are untouched."
            : "Forces every course to re-check OpenStreetMap next time it's opened, instead of using a saved local copy — useful after you've edited something on OSM yourself. Doesn't touch your rounds, players, or saved courses."}
        </div>

        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 6, marginTop: 4 }}>Sync diagnostics</div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.fairway, marginBottom: 4 }}>
          On this device: <b>{localCourseNames.length}</b> course{localCourseNames.length === 1 ? "" : "s"}
          {localCourseNames.length > 0 ? ` (${localCourseNames.join(", ")})` : ""}
        </div>
        <div style={{ fontFamily: sans, fontSize: 12, color: C.fairway, marginBottom: 10 }}>
          Waiting to sync: {pendingKeys.length === 0 ? "nothing — fully synced" : pendingKeys.join(", ")}
        </div>
        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={handleCheckServer} disabled={serverState.status === "loading"}>
          {serverState.status === "loading" ? "Checking…" : "🔄 Check server copy now"}
        </button>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 6, marginBottom: 16 }}>
          {serverState.status === "idle" && "Fetches what the server has for this account right now — doesn't change anything on this device or the server."}
          {serverState.status === "error" && `✗ ${serverState.message}`}
          {serverState.status === "ok" && (
            <>
              On the server: <b>{serverCourseNames.length}</b> course{serverCourseNames.length === 1 ? "" : "s"}
              {serverCourseNames.length > 0 ? ` (${serverCourseNames.join(", ")})` : ""}.
              {" "}{serverCourseNames.length === localCourseNames.length && serverCourseNames.every((n, i) => localCourseNames.includes(n))
                ? "Matches this device."
                : "⚠ Does not match this device — see counts/names above."}
            </>
          )}
        </div>

        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box" }} onClick={handlePullNow} disabled={pullState.status === "loading"}>
          {pullState.status === "loading" ? "Pulling…" : "⬇ Pull from server now"}
        </button>
        <div style={{ fontFamily: sans, fontSize: 11, color: C.turf, marginTop: 6, marginBottom: 16 }}>
          {pullState.status === "idle" && "Actually overwrites this device's courses/players/rounds/settings from the server (same rule as a normal sync — only for anything not still waiting to send its own change up). Use this if \"Check server copy now\" above shows a mismatch."}
          {pullState.status === "error" && `✗ ${pullState.message}`}
          {pullState.status === "ok" && "✓ Pulled. Counts above (\"On this device\") now reflect what just came down from the server."}
        </div>

        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box", borderColor: C.flag, color: C.flag }} onClick={onLogout}>Log out</button>
        <button style={{ ...btnGhost, width: "100%", boxSizing: "border-box", marginTop: 8 }} onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

export default function App() {
  const [tab, setTab] = useState("play");
  const [courses, setCoursesState] = useState([]);
  const [players, setPlayersState] = useState([]);
  const [rounds, setRoundsState] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [location, setLocation] = useState(null);
  const [distanceUnit, setDistanceUnitState] = useState("yd");
  const [voiceWakeWord, setVoiceWakeWordState] = useState("");
  const [mePlayerId, setMePlayerIdState] = useState(null);
  /* null when no round is being actively scored; otherwise { courseName, formatLabel, onBack }
     reported up by PlayTab (see its onActiveRoundChange effect) — drives the ribbon's compact
     "hamburger" header below, only while the Play tab is actually showing the scoring screen */
  const [activeRound, setActiveRound] = useState(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const compact = tab === "play" && !!activeRound;

  /* 15 Dec -- bumped by clearCourseCache below, and threaded onto CoursesTab as its React `key`
     (see that element further down), purely so clearing golf:osmHoleCache takes effect
     immediately even if CoursesTab is already mounted. CoursesTab reads the cache once at mount
     (`useState(() => loadOSMCache())`), so just rewriting localStorage while it's already
     mounted would silently do nothing until the user happened to switch tabs away and back --
     changing `key` forces React to unmount/remount it, which re-reads the (now-empty) cache. */
  const [cacheVersion, setCacheVersion] = useState(0);

  /* ---- account / server sync (25 Sep) ----
     authUser is null until someone's logged in, which gates the whole app behind
     AuthGate below (see the `if (!authUser)` return). The token itself lives only in
     a ref, never state — it doesn't need to trigger re-renders, and keeping it out of
     the setCourses/setPlayers/etc. closures below (which are useCallback'd with `[]`
     so their identity stays stable) means those closures can read "whatever the
     current token is" via the ref without needing authToken in their dependency
     array. authUser (id/email/name — safe to show in the UI) IS state, since the
     account chip in the header needs to re-render when it changes. */
  const [authUser, setAuthUserState] = useState(null);
  const authTokenRef = useRef(null);
  const [accountOpen, setAccountOpen] = useState(false);
  /* set once, at first render, from ?reset_token=... in the URL (the link a
     "forgot password" email points at — see forgot-password.php). Read with
     a lazy useState initializer rather than an effect so it's available for
     the very first render, before the loaded/authUser gates below decide
     what to show — a password-reset link should win over both "still
     loading" and "already logged in as someone else" states. */
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(window.location.search).get('reset_token'));

  useEffect(() => { if (!compact) setMenuOpen(false); }, [compact]);

  useEffect(() => {
    (async () => {
      const token = loadKey("golf:authToken", null);
      const user = loadKey("golf:authUser", null);
      if (token && user) {
        const result = await syncWithServer(token);
        if (result.ok) {
          authTokenRef.current = token;
          setAuthUserState(user);
        } else if (result.status === 401) {
          // the session itself is bad/expired — drop it and fall back to AuthGate.
          // Any other failure (offline, server unreachable) is NOT treated as a
          // logout: someone standing on the 14th hole with no signal should still
          // be able to keep scoring using whatever's already in localStorage.
          saveKey("golf:authToken", null);
          saveKey("golf:authUser", null);
        } else {
          authTokenRef.current = token;
          setAuthUserState(user);
        }
      }
      setCoursesState(loadKey("golf:courses", []));
      setPlayersState(loadKey("golf:players", []));
      setRoundsState(loadKey("golf:rounds", []));
      const settings = loadKey("golf:settings", { distanceUnit: "yd", voiceWakeWord: "" });
      setDistanceUnitState(settings?.distanceUnit === "m" ? "m" : "yd");
      setVoiceWakeWordState(typeof settings?.voiceWakeWord === "string" ? settings.voiceWakeWord : "");
      setMePlayerIdState(loadKey("golf:mePlayerId", null));
      setLoaded(true);
    })();
  }, []);

  /* 21 Dec -- resync on resume, not just at cold mount. Found while investigating a real "sync
     diagnostics" report (device showed 1 course, server showed 2, nothing pending): syncWithServer
     above only ever ran once, right when this page's JS first loaded (this mount effect, or
     handleAuthed on login) -- so if this device's local courses/players/rounds ever fell behind the
     server's (the earlier quota-exhaustion bug, or just a push that happened from a different
     moment/device), nothing ever pulled the server's correct, newer copy back down again unless the
     user did a genuine cold reload. For an app opened via a home-screen icon, that's rare --
     switching back to it from another app or the lock screen usually just resumes the same
     already-running page (a "visibilitychange", not a reload), so a divergence could sit there
     indefinitely with no way to notice short of opening this exact diagnostics panel. This effect
     re-runs syncWithServer every time the app is foregrounded again, so a stale local copy — with
     nothing of its own still pending — self-heals within moments of picking the phone back up,
     instead of requiring a manual force-quit-and-reopen. Throttled to at most once every 15s so
     rapidly flipping between apps doesn't hammer the server with redundant requests. */
  /* Shared by the visibility-resync effect below AND the diagnostics panel's manual "Pull from
     server now" button (added 21 Dec after the automatic triggers — cold reload, then
     visibilitychange — both failed to actually restore a course the server confirmed it has,
     which needed a way to test the PULL logic itself directly, independent of whichever app-
     lifecycle event was supposed to trigger it, and which doubles as a real manual recovery
     option for the user if those events turn out to be unreliable on their phone/browser).
     Returns the syncWithServer result so a caller (like the button) can show success/failure. */
  const pullFromServer = useCallback(async () => {
    const token = authTokenRef.current;
    if (!token) return { ok: false, notLoggedIn: true };
    const result = await syncWithServer(token);
    if (result.ok) {
      setCoursesState(loadKey("golf:courses", []));
      setPlayersState(loadKey("golf:players", []));
      setRoundsState(loadKey("golf:rounds", []));
      const settings = loadKey("golf:settings", { distanceUnit: "yd", voiceWakeWord: "" });
      setDistanceUnitState(settings?.distanceUnit === "m" ? "m" : "yd");
      setVoiceWakeWordState(typeof settings?.voiceWakeWord === "string" ? settings.voiceWakeWord : "");
      setMePlayerIdState(loadKey("golf:mePlayerId", null));
    } else if (result.status === 401) {
      authTokenRef.current = null;
      saveKey("golf:authToken", null);
      saveKey("golf:authUser", null);
      setAuthUserState(null);
    }
    // any other failure (offline / server unreachable) -- leave everything exactly as it is,
    // same reasoning as the mount effect: nothing more to do until connectivity returns.
    return result;
  }, []);

  const lastVisibilitySyncRef = useRef(0);
  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState !== "visible") return;
      if (!authTokenRef.current) return;
      const now = Date.now();
      if (now - lastVisibilitySyncRef.current < 15000) return;
      lastVisibilitySyncRef.current = now;
      pullFromServer();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  /* handed to AuthGate as onAuthed, and reused for the same job when someone logs in
     from an already-open session isn't possible (AuthGate only renders when logged
     out) — so this is the one and only place a token gets adopted after login/register. */
  const handleAuthed = useCallback(async (token, user) => {
    saveKey("golf:authToken", token);
    saveKey("golf:authUser", user);
    authTokenRef.current = token;
    await syncWithServer(token); // pull any existing server data / seed a brand-new account
    setCoursesState(loadKey("golf:courses", []));
    setPlayersState(loadKey("golf:players", []));
    setRoundsState(loadKey("golf:rounds", []));
    const settings = loadKey("golf:settings", { distanceUnit: "yd", voiceWakeWord: "" });
    setDistanceUnitState(settings?.distanceUnit === "m" ? "m" : "yd");
    setVoiceWakeWordState(typeof settings?.voiceWakeWord === "string" ? settings.voiceWakeWord : "");
    setMePlayerIdState(loadKey("golf:mePlayerId", null));
    setAuthUserState(user); // renders the main app now that this is set
  }, []);

  const logout = useCallback(() => {
    const token = authTokenRef.current;
    if (token) {
      fetch(`${API_BASE}/logout.php`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    }
    authTokenRef.current = null;
    saveKey("golf:authToken", null);
    saveKey("golf:authUser", null);
    // Clear local app data too, so the next account logged into on this device
    // doesn't briefly see this account's courses/players/rounds before its own
    // server sync overwrites them.
    saveKey("golf:courses", []); setCoursesState([]);
    saveKey("golf:players", []); setPlayersState([]);
    saveKey("golf:rounds", []); setRoundsState([]);
    saveKey("golf:mePlayerId", null); setMePlayerIdState(null);
    saveKey(ACTIVE_ROUND_KEY, null);
    // 21 Dec — also clear any not-yet-confirmed pushes queued for THIS account; otherwise the
    // next account logged into on this device would inherit them and they'd get sent (and
    // retried) under the new account's token.
    saveKey(PENDING_SYNC_KEY, {});
    setAccountOpen(false);
    setAuthUserState(null);
  }, []);

  /* both settings live in the one "golf:settings" object — always read-merge-write so toggling
     one (e.g. the yd/m switch) can never silently wipe out the other */
  const setDistanceUnit = useCallback((u) => {
    setDistanceUnitState(u);
    const next = { ...loadKey("golf:settings", {}), distanceUnit: u };
    saveKey("golf:settings", next);
    pushToServer(authTokenRef, "settings", next);
  }, []);
  const setVoiceWakeWord = useCallback((w) => {
    setVoiceWakeWordState(w);
    const next = { ...loadKey("golf:settings", {}), voiceWakeWord: w };
    saveKey("golf:settings", next);
    pushToServer(authTokenRef, "settings", next);
  }, []);
  const setMePlayerId = useCallback((id) => {
    setMePlayerIdState(id);
    saveKey("golf:mePlayerId", id);
    pushToServer(authTokenRef, "mePlayerId", id);
  }, []);

  const setCourses = useCallback((next) => {
    setCoursesState(next);
    saveKey("golf:courses", next);
    pushToServer(authTokenRef, "courses", next);
  }, []);
  const setPlayers = useCallback((next) => {
    setPlayersState(next);
    saveKey("golf:players", next);
    pushToServer(authTokenRef, "players", next);
  }, []);
  const setRounds = useCallback((next) => {
    setRoundsState(next);
    saveKey("golf:rounds", next);
    pushToServer(authTokenRef, "rounds", next);
  }, []);

  /* 15 Dec -- "export my round data" / "clear only the course cache without losing my round
     data" -- a real user request after the offline-import troubleshooting made it obvious there
     was no way to do either. These two are deliberately independent of each other and of
     everything else: exportRoundData is a pure read (never touches localStorage), and
     clearCourseCache touches ONLY golf:osmHoleCache -- never golf:rounds/players/courses/
     settings/mePlayerId, so it can never lose round history the way clearing a browser's full
     site data would. Both live in AccountModal (opened from the header's account chip), grouped
     under a "Data" section below the login-related controls -- these are account-wide data
     actions, not something that belongs on any one tab. */
  const exportRoundData = useCallback(() => {
    const payload = {
      app: "Linksman",
      exportedAt: new Date().toISOString(),
      version: 1,
      rounds,
      players,
      courses,
      mePlayerId,
      settings: { distanceUnit, voiceWakeWord },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `linksman-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [rounds, players, courses, mePlayerId, distanceUnit, voiceWakeWord]);

  const clearCourseCache = useCallback(() => {
    saveKey("golf:osmHoleCache", {});
    setCacheVersion((v) => v + 1); // forces CoursesTab (keyed on this) to remount and re-read
  }, []);

  const requestLocation = useCallback(() => {
    return new Promise((resolve) => {
      if (!navigator.geolocation) { resolve(null); return; }
      navigator.geolocation.getCurrentPosition(
        (pos) => { const loc = { lat: pos.coords.latitude, lon: pos.coords.longitude }; setLocation(loc); resolve(loc); },
        () => resolve(null)
      );
    });
  }, []);

  /* takes priority over the loading/login gates below — someone arriving via
     a password-reset email link should see that screen immediately, whether
     or not they're already logged in as some account on this device (e.g.
     the link was opened on a shared/different browser) or the usual
     localStorage hydration has finished yet. */
  if (resetToken) {
    return (
      <ResetPasswordScreen
        token={resetToken}
        onDone={(token, user) => { handleAuthed(token, user); setResetToken(null); }}
      />
    );
  }

  if (!loaded) {
    return <div style={{ padding: 40, fontFamily: sans, color: C.turf }}>Loading…</div>;
  }

  if (!authUser) {
    return <AuthGate onAuthed={handleAuthed} />;
  }

  return (
    <div style={{ minHeight: "100vh", background: C.paper, fontFamily: sans }}>
      <div style={{ background: C.fairway, padding: "16px 14px 0", position: "relative" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            {/* hamburger: hidden/collapsed (width+opacity animated to 0) outside compact mode,
                rather than unmounted, so it visibly grows in as the tab row collapses below */}
            <button
              onClick={() => setMenuOpen((o) => !o)}
              aria-label="Menu"
              aria-expanded={menuOpen}
              style={{
                ...hamburgerBtnStyle,
                width: compact ? 34 : 0,
                opacity: compact ? 1 : 0,
                border: compact ? hamburgerBtnStyle.border : "none",
                transform: compact ? "scale(1)" : "scale(0.4)",
                pointerEvents: compact ? "auto" : "none",
                transition: "width 0.25s ease, opacity 0.2s ease, transform 0.25s ease",
                overflow: "hidden",
              }}
            >
              ☰
            </button>
            {compact ? (
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: serif, fontSize: 16, color: C.white, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {activeRound.courseName}
                </div>
                <div style={{ fontFamily: sans, fontSize: 10, color: "rgba(251,249,242,0.7)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                  {activeRound.formatLabel}
                </div>
              </div>
            ) : (
              <div style={{ fontFamily: serif, fontSize: 22, color: C.white }}>Linksman</div>
            )}
          </div>
          <div style={{ display: "flex", gap: 2, background: "rgba(251,249,242,0.12)", borderRadius: 5, padding: 2, flexShrink: 0 }}>
            {["yd", "m"].map((u) => (
              <button key={u} onClick={() => setDistanceUnit(u)}
                style={{
                  fontFamily: sans, fontSize: 11, fontWeight: 700, padding: "4px 9px", borderRadius: 4, border: "none", cursor: "pointer",
                  background: distanceUnit === u ? C.brass : "transparent",
                  color: distanceUnit === u ? C.fairwayDark : "rgba(251,249,242,0.7)",
                }}>
                {u === "yd" ? "Yd" : "M"}
              </button>
            ))}
          </div>
          {/* account chip (25 Sep) — initial-letter avatar; tapping it opens AccountModal
              (email + log out). Kept out of `compact` mode's collapse since it's small and
              there's no real crowding even alongside the hamburger. */}
          <button
            onClick={() => setAccountOpen(true)}
            aria-label="Account"
            style={{
              width: 30, height: 30, borderRadius: "50%", flexShrink: 0, border: "1px solid rgba(251,249,242,0.35)",
              background: "rgba(251,249,242,0.12)", color: C.white, fontFamily: sans, fontSize: 13, fontWeight: 700,
              cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
            }}
          >
            {(authUser?.name || authUser?.email || "?").trim().charAt(0).toUpperCase()}
          </button>
        </div>
        {/* full tab row collapses to zero height/opacity in compact mode instead of the
            hamburger appearing alongside it — the two visually swap places, "zooming" into
            the hamburger as requested */}
        <div style={{ display: "flex", maxHeight: compact ? 0 : 60, opacity: compact ? 0 : 1, overflow: "hidden", transition: "max-height 0.28s ease, opacity 0.2s ease" }}>
          <Tab label="Play" active={tab === "play"} onClick={() => setTab("play")} />
          <Tab label="Courses" active={tab === "courses"} onClick={() => setTab("courses")} />
          <Tab label="Players" active={tab === "players"} onClick={() => setTab("players")} />
          <Tab label="History" active={tab === "history"} onClick={() => setTab("history")} />
        </div>
        {menuOpen && compact && (
          <NavMenu tab={tab} setTab={setTab} onClose={() => setMenuOpen(false)} activeRound={activeRound} />
        )}
      </div>
      <div style={{ maxWidth: 960, margin: "0 auto", padding: "22px 20px 60px" }}>
        {tab === "play" && <PlayTab courses={courses} players={players} setPlayers={setPlayers} rounds={rounds} setRounds={setRounds} distanceUnit={distanceUnit} mePlayerId={mePlayerId} voiceWakeWord={voiceWakeWord} onActiveRoundChange={setActiveRound} authTokenRef={authTokenRef} myUserId={authUser?.id} />}
        {tab === "courses" && <CoursesTab key={cacheVersion} courses={courses} setCourses={setCourses} location={location} requestLocation={requestLocation} distanceUnit={distanceUnit} />}
        {tab === "players" && <PlayersTab players={players} setPlayers={setPlayers} distanceUnit={distanceUnit} mePlayerId={mePlayerId} setMePlayerId={setMePlayerId} voiceWakeWord={voiceWakeWord} setVoiceWakeWord={setVoiceWakeWord} />}
        {tab === "history" && <HistoryTab rounds={rounds} players={players} courses={courses} distanceUnit={distanceUnit} />}
      </div>
      {accountOpen && (
        <AccountModal user={authUser} onClose={() => setAccountOpen(false)} onLogout={logout} onExportRounds={exportRoundData} onClearCourseCache={clearCourseCache} courses={courses} authTokenRef={authTokenRef} onPullFromServer={pullFromServer} />
      )}
    </div>
  );
}
