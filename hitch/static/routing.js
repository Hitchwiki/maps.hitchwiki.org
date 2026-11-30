/* Hitchhiking route planner for the main map.
 *
 * License: AGPL 3.0
 * Author: Till Wenke
 * Github: @tillwenke
 * Website: https://tillwenke.github.io/
 *
 * Self-contained: ports the corridor-aware routing engine (see
 * hitch/scripts/repeatable_router.py) into the browser, and drives a
 * Google-Maps-style start/destination UI that transforms the search bar.
 *
 * Relies on globals from map.js: `map` (the Leaflet map), `markerCluster`
 * (the spot cluster), `setSpotsVisible`, and `getMapMode`.
 */
(function () {
  "use strict";

  // Analytics helper from base.html. Resolved once through a local alias rather
  // than referenced as a bare global, because this file is also exercised under
  // node with only `window`/`document`/`fetch` stubbed (see CLAUDE.md), where a
  // bare hmTrack would be a ReferenceError instead of a no-op.
  const hmTrack = (typeof window !== "undefined" && window.hmTrack) || function () {};
  const hmVariant = (typeof window !== "undefined" && window.hmVariant) ||
    function (_name, variants) { return variants[0]; };

  // Same reasoning as hmTrack above, for map.js's tr() (client-side i18n, see
  // hitch/static/map.js): guarded so headless node runs of this file don't throw.
  // Falls back to plain English with {placeholder}s substituted by hand.
  function T(text, vars) {
    if (typeof tr === "function") return tr(text, vars);
    if (!vars) return text;
    return Object.keys(vars).reduce((s, k) => s.split("{" + k + "}").join(vars[k]), text);
  }

  // ---- engine constants --------------------------------------------------
  const WALK_KMH = 5, CAR_KMH = 100, CAR_FACTOR = 1.25, EARTH_KM = 6371;
  const MID_WAIT_X = 1.5;
  // IDEAS #1348: an edge's wait is a raw mean over `support` rides (59% rest on 2). Rank on a wait shrunk toward the
  // global median by support, so a lucky 2-ride 5 min no longer beats a 30-ride spot. 0 disables.
  const WAIT_SHRINK_K = 10;
  // How far one is willing to walk — applied uniformly to first/last mile
  // (origin<->spot, spot<->dest) AND to hops between spots. A smaller transfer
  // cap disconnects sparse intercity corridors (Berlin<->Amsterdam needs ~8 km
  // hops), so we keep them equal; the graph stays small (~90k walk edges).
  const DEFAULT_MAX_WALK = 20;
  const TRANSFER_KM = DEFAULT_MAX_WALK;
  const ORIGIN = -2, DEST = -1, NO_TREE = -1;
  // Mirrors MIN_SUPPORT in build_ride_routes.py: an edge below this was taken by
  // one hitchhiker once, and only exists in the lazily loaded fallback graph.
  const MIN_SUPPORT = 2;
  // A normal road journey is already longer than the crow-flight distance, and
  // carKm includes the engine's 1.25 road-distance factor. Past this ratio the
  // logged corridor itself is meaningfully indirect, so say so without calling
  // the route wrong: it can still be the best route supported by our data.
  const CIRCUITOUS_RATIO = 2;
  const ALT_COLORS = ["#1a73e8", "#e8710a", "#188038"]; // fastest first

  // ---- small helpers -----------------------------------------------------
  function haversineKm(a, b) {
    const r = Math.PI / 180;
    const dlat = (b[0] - a[0]) * r, dlon = (b[1] - a[1]) * r;
    const s = Math.sin(dlat / 2) ** 2 +
      Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dlon / 2) ** 2;
    return EARTH_KM * 2 * Math.asin(Math.sqrt(s));
  }
  function routeDistanceRatio(rt, start, dest) {
    const directKm = haversineKm(start, dest);
    if (directKm < 0.1) return 1;
    return (rt.carKm + rt.walkKm) / directKm;
  }
  function isCircuitous(rt, start, dest) {
    return routeDistanceRatio(rt, start, dest) >= CIRCUITOUS_RATIO;
  }

  // Small pure seam for the headless Node acceptance test. It contains no
  // route state and is also useful to future UI surfaces that need the same
  // honest directness classification.
  window.RoutingDirectness = { routeDistanceRatio, isCircuitous, threshold: CIRCUITOUS_RATIO };
  function firstBoardingPoint(rt) {
    const firstRide = rt && rt.legs && rt.legs.find((leg) => leg.mode === "car");
    return firstRide ? firstRide.from : null;
  }
  window.RoutingStartCta = { firstBoardingPoint };
  class MinHeap {
    constructor() { this.h = []; }
    push(x) { const h = this.h; h.push(x); let i = h.length - 1;
      while (i > 0) { const p = (i - 1) >> 1; if (h[p][0] <= h[i][0]) break; [h[p], h[i]] = [h[i], h[p]]; i = p; } }
    pop() { const h = this.h, top = h[0], last = h.pop();
      if (h.length) { h[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = 2 * i + 2, m = i;
        if (l < h.length && h[l][0] < h[m][0]) m = l; if (r < h.length && h[r][0] < h[m][0]) m = r;
        if (m === i) break; [h[m], h[i]] = [h[i], h[m]]; i = m; } } return top; }
    get size() { return this.h.length; }
  }

  // ---- graph construction ------------------------------------------------
  function buildRouter(rep) {
    const spots = rep.spots;
    const treeAdj = [];            // t_id -> Map u -> [[v, km, wait], ...]
    const board = new Map();       // u -> [[t_id, v, km, wait], ...]
    const edgeKm = new Map();      // u*1e7+v -> km
    const edgeSupport = new Map(); // u*1e7+v -> rides that took this edge
    const carSpots = new Set();
    const waits = [];
    const allW = [];
    rep.trees.forEach((t) => t.nodes.forEach((n) => { if (n.length > 3 && n[3] != null) allW.push(n[3]); }));
    allW.sort((a, b) => a - b);
    const medW = allW.length ? allW[allW.length >> 1] : 0;
    rep.trees.forEach((t) => {
      const tId = treeAdj.length, adj = new Map(), nodes = t.nodes;
      nodes.forEach((n) => {
        const from = n[1] === -1 ? t.s : nodes[n[1]][0], to = n[0];
        const support = n[2];
        const rawWait = n.length > 3 ? n[3] : null;  // shown to the user; the shrunk `wait` below is for ranking only
        let wait = rawWait;
        if (wait != null && WAIT_SHRINK_K > 0) wait = (support * wait + WAIT_SHRINK_K * medW) / (support + WAIT_SHRINK_K);
        const km = haversineKm(spots[from], spots[to]) * CAR_FACTOR;
        if (!adj.has(from)) adj.set(from, []);
        adj.get(from).push([to, km, wait]);
        // Boarding is only allowed at a corridor's root (t.s) — the spot where its
        // rides actually start. Mid-corridor nodes are pass-through points the car
        // drives past; you can't flag a fresh ride there. Downstream edges are
        // reached by continuing the ride (treeAdj), not by boarding here.
        if (from === t.s) {
          if (!board.has(from)) board.set(from, []);
          board.get(from).push([tId, to, km, wait, undefined, rawWait]);
        } else if (from !== to) {
          // IDEAS #1344/#1345: a known spot the corridor passes is also a place riders started rides; allow boarding
          // there with the wait x MID_WAIT_X (less evidence than a root). Roots keep priority via the lower wait.
          if (!board.has(from)) board.set(from, []);
          board.get(from).push([tId, to, km, wait, MID_WAIT_X, rawWait]);
        }
        edgeKm.set(from * 1e7 + to, km);
        // The same (from, to) pair can appear in several corridors; the strongest
        // evidence for that road segment is what we report to the user.
        const key = from * 1e7 + to;
        edgeSupport.set(key, Math.max(edgeSupport.get(key) || 0, support));
        if (rawWait != null) waits.push(rawWait);
        carSpots.add(from); carSpots.add(to);
      });
      treeAdj.push(adj);
    });
    const defaultWait = waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : 0;
    // Node-level wait fallback: for a spot with no recorded wait on a given
    // boardable edge, its own other rides are still better evidence than the
    // global mean. spotWait[u] = mean of the recorded waits across u's boardable
    // edges; used only when the edge itself logged none. (IDEAS.md #70)
    const spotWait = new Map();
    board.forEach((edges, u) => {
      const ws = edges.filter((e) => e[4] == null).map((e) => e[5]).filter((w) => w != null);
      if (ws.length) spotWait.set(u, ws.reduce((a, b) => a + b, 0) / ws.length);
    });
    const R = { spots, treeAdj, board, edgeKm, edgeSupport, defaultWait, spotWait, nTrees: treeAdj.length,
      carSpots: [...carSpots], walkAdj: new Map(), grid: null, cellDeg: 0, walkReady: false };
    return R;
  }

  // Walk adjacency between spots within TRANSFER_KM, plus a grid for lookups.
  function ensureWalk(R) {
    if (R.walkReady) return;
    R.cellDeg = TRANSFER_KM / (EARTH_KM * Math.PI / 180);
    const key = (cy, cx) => cy * 100000 + cx;
    const grid = new Map();
    R.carSpots.forEach((idx) => {
      const s = R.spots[idx];
      const k = key(Math.floor(s[0] / R.cellDeg), Math.floor(s[1] / R.cellDeg));
      if (!grid.has(k)) grid.set(k, []); grid.get(k).push(idx);
    });
    R.grid = grid; R.key = key;
    const walkAdj = new Map();
    R.carSpots.forEach((idx) => {
      const s = R.spots[idx], cy = Math.floor(s[0] / R.cellDeg), cx = Math.floor(s[1] / R.cellDeg);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const arr = grid.get(key(cy + dy, cx + dx)); if (!arr) continue;
        arr.forEach((j) => { if (j <= idx) return; const km = haversineKm(s, R.spots[j]);
          if (km <= TRANSFER_KM) {
            if (!walkAdj.has(idx)) walkAdj.set(idx, []); walkAdj.get(idx).push([j, km]);
            if (!walkAdj.has(j)) walkAdj.set(j, []); walkAdj.get(j).push([idx, km]); } });
      }
    });
    R.walkAdj = walkAdj; R.walkReady = true;
  }

  // Car-graph spots within maxKm of a point (first/last mile can be long, so we
  // scan a wider neighbourhood than the transfer grid cell).
  function spotsNear(R, pt, maxKm) {
    const rad = Math.ceil(maxKm / TRANSFER_KM);
    const cy = Math.floor(pt[0] / R.cellDeg), cx = Math.floor(pt[1] / R.cellDeg), out = [];
    for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
      const arr = R.grid.get(R.key(cy + dy, cx + dx)); if (!arr) continue;
      arr.forEach((idx) => { const km = haversineKm(pt, R.spots[idx]); if (km <= maxKm) out.push([idx, km]); });
    }
    return out;
  }

  // ---- query -------------------------------------------------------------
  function route(R, start, dest, maxWalk, penalty) {
    const wmin = (km) => km / WALK_KMH * 60, cmin = (km) => km / CAR_KMH * 60;
    const M = R.nTrees + 2, enc = (spot, cor) => spot * M + (cor + 1);
    const dist = new Map(), prev = new Map(), pq = new MinHeap();
    const relax = (nst, t, entry) => {
      if (t < (dist.get(nst) ?? Infinity)) { dist.set(nst, t); prev.set(nst, entry); pq.push([t, nst]); } };
    spotsNear(R, start, maxWalk).forEach(([idx, km]) => relax(enc(idx, NO_TREE), wmin(km), [ORIGIN, "walk", km, 0]));
    const destSpots = new Map(spotsNear(R, dest, maxWalk));
    let best = Infinity;
    const directKm = haversineKm(start, dest);
    if (directKm <= maxWalk) { best = wmin(directKm); prev.set(DEST, [ORIGIN, "walk", directKm, 0]); }
    while (pq.size) {
      const [d, st] = pq.pop();
      if (d > (dist.get(st) ?? Infinity)) continue;
      if (d >= best) break;
      const spot = Math.floor(st / M), corridor = st % M - 1;
      if (corridor !== NO_TREE) {
        const cont = R.treeAdj[corridor].get(spot);
        if (cont) cont.forEach(([v, km]) => {
          const mult = penalty ? (penalty.get(spot * 1e7 + v) || 1) : 1;
          relax(enc(v, corridor), d + cmin(km) * mult, [st, "car", km, 0]); });
      }
      const bd = R.board.get(spot);
      if (bd) bd.forEach(([tId, v, km, wait, wx, rawW]) => {
        const w = ((wait == null) ? (R.spotWait.get(spot) ?? R.defaultWait) : wait) * (wx || 1);
        const mult = penalty ? (penalty.get(spot * 1e7 + v) || 1) : 1;
        relax(enc(v, tId), d + cmin(km) * mult + w, [st, "board", km, rawW != null ? rawW : w / (wx || 1)]); });
      const wk = R.walkAdj.get(spot);
      if (wk) wk.forEach(([v, km]) => relax(enc(v, NO_TREE), d + wmin(km), [st, "walk", km, 0]));
      if (destSpots.has(spot)) { const t = d + wmin(destSpots.get(spot));
        if (t < best) { best = t; prev.set(DEST, [st, "walk", destSpots.get(spot), 0]); } }
    }
    if (best === Infinity) {
      // #1669: remember the reached spot nearest the destination (where the logged network stops),
      // so a "gap in the middle" can be logged as a coarse cell + km. Records data only.
      let g = null;
      dist.forEach((_t, st) => { const sp = R.spots[Math.floor(st / M)]; if (!sp) return;
        const km = haversineKm(sp, dest); if (!g || km < g.km) g = { lat: sp[0], lon: sp[1], km: km }; });
      R.lastGap = g;
      return { found: false };
    }
    const markOf = (n) => (n === ORIGIN || n === DEST) ? n : Math.floor(n / M);
    const coord = (m) => m === ORIGIN ? start : m === DEST ? dest : R.spots[m];
    const raw = []; const carEdges = new Set(); let node = DEST;
    while (node !== ORIGIN) { const [p, kind, km, wait] = prev.get(node); const a = markOf(p), b = markOf(node);
      raw.push([kind, a, b, km, wait]); if ((kind === "car" || kind === "board") && a >= 0 && b >= 0) carEdges.add(a * 1e7 + b); node = p; }
    raw.reverse();
    const legs = [];
    raw.forEach(([kind, a, b, km, wait]) => {
      const mode = kind === "walk" ? "walk" : "car";
      // A ride is only as well-evidenced as its weakest edge, so a leg carries the
      // minimum support of the edges it absorbs (undefined on walk legs).
      const sup = mode === "car" ? (R.edgeSupport.get(a * 1e7 + b) || 1) : Infinity;
      const last = legs[legs.length - 1];
      if (last && last.mode === mode && kind !== "board") {
        last.km += km; last.path.push(coord(b)); last.to = coord(b);
        last.support = Math.min(last.support, sup);
      } else legs.push({ mode, from: coord(a), to: coord(b), km, path: [coord(a), coord(b)],
        waitMin: kind === "board" ? wait : 0, support: sup });
    });
    legs.forEach((l) => { l.minutes = l.km / (l.mode === "walk" ? WALK_KMH : CAR_KMH) * 60; });
    const walkKm = legs.filter((l) => l.mode === "walk").reduce((s, l) => s + l.km, 0);
    const carKm = legs.filter((l) => l.mode === "car").reduce((s, l) => s + l.km, 0);
    const walkMin = legs.filter((l) => l.mode === "walk").reduce((s, l) => s + l.minutes, 0);
    const waitMin = legs.reduce((s, l) => s + l.waitMin, 0);
    const totalMin = legs.reduce((s, l) => s + l.minutes, 0) + waitMin;
    // Weakest link over the whole route: < MIN_SUPPORT means at least one ride
    // here was logged by a single hitchhiker, which the UI has to disclose.
    const minSupport = legs.reduce((s, l) => Math.min(s, l.support), Infinity);
    return { found: true, totalMin, waitMin, walkMin, walkKm, carKm, legs, carEdges, minSupport };
  }

  const FIRST_LEG_AWAY_MIN = 4;
  // Up to k sufficiently-different routes (penalty method).
  function alternatives(R, start, dest, maxWalk, k, maxOverlap) {
    const pen = new Map(), kept = [], keptEdges = [];
    R.lastGap = null;  // #1669: only a failed route() in this call may set it
    R.lastCapped = 0;  // routes found but dropped by the #1420 detour cap
    for (let attempt = 0; attempt < k * 8 && kept.length < k; attempt++) {
      const res = route(R, start, dest, maxWalk, pen);
      if (!res.found) break;
      res.carEdges.forEach((e) => pen.set(e, (pen.get(e) || 1) * 2.5));
      // IDEAS #1420: never offer a chain that drives more than 4x the straight line + 150 km
      // (Helsinki -> Tallinn came back as 5430 km / 76 h in 42 legs). Such a chain is a graph
      // artefact (a sea crossing nobody logged), not a ride; the caller falls through to the
      // one-off graph and then the honest no-route message.
      if (res.carKm > 4 * haversineKm(start, dest) + 150) { R.lastCapped++; continue; }
      let similar = false;
      for (const [edges, km] of keptEdges) {
        let shared = 0;
        res.carEdges.forEach((e) => { if (edges.has(e)) shared += R.edgeKm.get(e) || 0; });
        if (shared / (Math.min(res.carKm, km) || 1) >= maxOverlap) { similar = true; break; }
      }
      if (similar) continue;
      kept.push(res); keptEdges.push([res.carEdges, res.carKm]);
    }
    // #1426: a first car leg that ends farther from B than it started (a loop via a hub behind A)
    // costs FIRST_LEG_AWAY_MIN minutes per km of retreat when ranking. Reorders only; adds/removes nothing.
    const away = (r) => { const c = r.legs.find((l) => l.mode === "car"); return c ? Math.max(0, haversineKm(c.to, dest) - haversineKm(c.from, dest)) : 0; };
    const weak1 = (r) => { const c = r.legs.find((l) => l.mode === "car"); return c && c.support <= 2 ? 60 : 0; };
    const cost = (r) => r.totalMin + FIRST_LEG_AWAY_MIN * away(r) + weak1(r);
    return kept.map((r, i) => [r, i]).sort((x, y) => cost(x[0]) - cost(y[0]) || x[1] - y[1]).map((x) => x[0]);
  }

  // ======================================================================
  // UI
  // ======================================================================
  const RJ = {
    active: false, router: null,
    spots: null,                    // shared spot array, indexed by both graphs
    fallback: { promise: null, router: null },
    searchToken: null,              // invalidates an in-flight fallback search
    start: null, dest: null,        // { latlng:[lat,lon], label }
    activeField: "start",
    routes: [], highlight: 0,
    routeLayer: null, spotLayer: null, tagLayer: null, tagMarker: null,
    startMarker: null, destMarker: null,
    streetCache: new Map(),
  };
  window.RoutingUI = RJ;
  // Expose the control methods on the shared object too — map.js (navigateHome,
  // the map-click guard) calls RoutingUI.close()/.active. RJ itself is only the
  // state bag; open/close are closures, so they must be attached explicitly
  // (function declarations are hoisted, so this runs before they're defined).
  RJ.open = open;
  RJ.close = close;
  RJ.showAgain = showAgain;
  RJ.openBetween = openBetween;
  RJ.openTo = openTo;
  RJ.openFrom = openFrom;
  // Test-only hook: the routing graph builder and Dijkstra core have no DOM
  // dependency, so headless tests exercise them directly (see
  // tests/routing_wait_fallback.test.js and the CLAUDE.md note on running
  // routing.js under node).
  window.RoutingInternals = { nearestSpot, snapCandidates, reverseReach, buildRouter, ensureWalk, route, buildItinerary, fillLegEvidence, loadFallbackRouter };

  fetch("/repeatable_routes.json").then((r) => r.json()).then((rep) => {
    RJ.spots = rep.spots;
    RJ.spotsKey = rep.spots_key || null;
    RJ.router = buildRouter(rep); ensureWalk(RJ.router);
    // A shared #dir link may have opened the planner before the data arrived
    // (compute() showed "Loading route data…"); run it now that we can.
    if (RJ.active && RJ.start && RJ.dest && !RJ.routes.length) compute();
  }).catch((e) => console.error("routing data failed", e));

  // Pass 2's graph: every corridor, including the ones a single ride established.
  // ~4 MB against repeatable_routes.json's 1.3 MB, and most searches never need
  // it — so it is fetched the first time a search comes back empty, not on load.
  // Resolves to null (once, cached) if it can't be used, so we degrade to the
  // old "no route found" message instead of retrying the download per search.
  function loadFallbackRouter() {
    if (RJ.fallback.promise) return RJ.fallback.promise;
    RJ.fallback.promise = fetch("/oneoff_routes.json")
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then((weak) => {
        // Its node indices address repeatable_routes.json's spot array. If only
        // one of the pair was regenerated they no longer agree, and every route
        // we drew from it would run through the wrong spots — refuse instead.
        // Older files carry no spots_key; fall back to the count alone.
        const same = (w, sp, key) => w.spot_count === sp.length && (!w.spots_key || !key || w.spots_key === key);
        if (same(weak, RJ.spots, RJ.spotsKey)) return [RJ.spots, weak];
        // #1711: both files are rebuilt daily (~03:04Z) and the spot set grows, so a tab
        // loaded before the rebuild always mismatches here. Fetch a fresh matching pair,
        // bypassing caches, and give the fallback graph its own spot array. RJ.spots is
        // only used to build this graph, so the repeatable graph is left untouched.
        hmTrack("route_fallback_mismatch", {});
        const get = (u) => fetch(u, { cache: "reload" }).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
        return Promise.all([get("/repeatable_routes.json"), get("/oneoff_routes.json")]).then(([rep, w2]) => {
          if (!same(w2, rep.spots, rep.spots_key || null)) throw new Error("spot index mismatch");
          return [rep.spots, w2];
        });
      })
      .then(([spots, weak]) => {
        const R = buildRouter({ spots: spots, trees: weak.trees });
        ensureWalk(R);
        RJ.fallback.router = R;
        return R;
      })
      .catch((e) => {
        console.error("one-off routing data failed", e);
        // #1710: say why, once per tab. A spot_count mismatch means the two files were rebuilt
        // between this tab loading the repeatable graph and its first failed search.
        const m = String(e && e.message || "");
        RJ.fallback.err = m === "spot index mismatch" ? "mismatch" : (m.indexOf("HTTP") === 0 ? "http" : "parse");
        hmTrack("route_fallback_failed", { why: RJ.fallback.err });
        return null;
      });
    return RJ.fallback.promise;
  }

  const photon = (typeof L !== "undefined" && L.Control && L.Control.Geocoder)
    // #1708/#1794: Photon's "default" language sent "Rome"/"Zurich" to US villages; de/fr/it
    // localise, everything else resolves best in English.
    ? L.Control.Geocoder.photon({ geocodingQueryParams: { lang: ["de", "fr"].includes(window.__LANG__) ? window.__LANG__ : "en" } }) : null;

  function fmtTime(min) {
    min = Math.round(min);
    const h = Math.floor(min / 60), m = min % 60;
    return h ? `${h}h${String(m).padStart(2, "0")}` : `${m}m`;
  }
  function fmtClock(d) { return d.toLocaleTimeString(window.__LANG__ || [], { hour: "numeric", minute: "2-digit" }); }
  function fmtDay(d) { return d.toLocaleDateString([], { weekday: "short" }); }
  // Distance display follows the user's unit setting. The conversion helpers live in
  // map.js; fall back to metric so routing.js still runs standalone (node harness),
  // where map.js isn't loaded. All routing maths stays in km either way.
  const dispKm = (km) => (typeof toDisplayDistance === "function" ? toDisplayDistance(km) : km);
  const dispUnit = () => (typeof distanceUnitLabel === "function" ? distanceUnitLabel() : "km");
  // Sub-10 km legs are usually walks, where 0.4 vs 0 km is the whole message.
  function fmtKm(km) { const v = dispKm(km); return v < 10 ? v.toFixed(1) : String(Math.round(v)); }
  function fmtDist(km) { return `${fmtKm(km)} ${dispUnit()}`; }

  const WALK_ICON = "fa-solid fa-person-walking";
  const RIDE_ICON = "fa-solid fa-thumbs-up";

  // Transit-app style mode strip: one glyph per leg, in travel order, so the shape
  // of a route (walk, two rides, walk) reads before any of the numbers do. A long
  // intercity route can have a dozen legs, which would wrap into a wall of chips —
  // truncate and count the rest, as a transit app does with its line badges.
  const MAX_CHIPS = 7;
  function chipStrip(rt) {
    const chip = (l) => `<span class="rp-chip rp-chip-${l.mode}"><i class="${
      l.mode === "walk" ? WALK_ICON : RIDE_ICON}"></i><span>${fmtDist(l.km)}</span></span>`;
    const shown = rt.legs.slice(0, MAX_CHIPS).map(chip);
    const rest = rt.legs.length - MAX_CHIPS;
    if (rest > 0) shown.push(`<span class="rp-chip rp-chip-more">+${rest}</span>`);
    return shown.join('<i class="fa-solid fa-chevron-right rp-chip-sep"></i>');
  }

  // Permalink to a spot's own page, same id as generate_spot_id() in show.py.
  function spotHref(c) { return `/spot/${c[0].toFixed(5)}_${c[1].toFixed(5)}`; }

  // Reverse-geocoded names for the spots on a route, filled in asynchronously:
  // the itinerary renders with coordinates and swaps in a place name when Photon
  // answers. Cached per coordinate so re-expanding a route costs no requests.
  const labelCache = new Map();
  function fillSpotLabel(el, c) {
    const key = c[0].toFixed(5) + "_" + c[1].toFixed(5);
    if (labelCache.has(key)) { el.textContent = labelCache.get(key); return; }
    if (!photon || !photon.reverse) return;
    photon.reverse(L.latLng(c[0], c[1]), 4096, (results) => {
      const r = results && results[0];
      if (!r) return;
      const p = r.properties || {};
      // Photon's `name` is the nearest street or POI; `city` is what a person
      // would say. Prefer city, matching route_preview.py's endpoint labels.
      const name = p.city || p.name || p.county || (r.name || "").split(",")[0];
      if (!name) return;
      labelCache.set(key, name);
      el.textContent = name;
    });
  }

  // What hitchhikers actually wrote about a boarding spot, surfaced on the car
  // leg that boards there — the map's answer to komoot showing photos along a
  // road. Rating, the spot's typical wait, and the most recent substantial
  // comment with its date (most recent, not longest: a five-year-old essay is
  // worth less than last month's "police moved me on"). Pulled lazily from the
  // same per-spot file the spot pane uses, cached so re-expanding a route or
  // switching options costs no extra requests. No photo here: the privacy
  // question on route-embedded spot photos is unresolved.
  const EVIDENCE_MIN_COMMENT = 40;
  const evidenceCache = new Map();
  function fillLegEvidence(bodyEl, c) {
    if (typeof fetch !== "function" || !bodyEl) return;
    const key = c[0].toFixed(5) + "_" + c[1].toFixed(5);
    const render = (d) => {
      if (!d) return;
      const box = document.createElement("div");
      box.className = "rp-evi";
      const sum = document.createElement("span");
      sum.className = "rp-evi-sum";
      const bits = [];
      if (d.rating != null) bits.push("★ " + d.rating.toFixed(1));
      if (d.waitMin != null) bits.push(T("~{time} wait", { time: fmtTime(d.waitMin) }));
      bits.push(T(d.count === 1 ? "{n} logged ride" : "{n} logged rides", { n: d.count }));
      sum.textContent = bits.join("  ·  ");
      box.appendChild(sum);
      if (d.comment) {
        const q = document.createElement("span");
        q.className = "rp-evi-q";
        q.textContent = "“" + d.comment + "”";
        if (d.commentDate) {
          const dt = document.createElement("span");
          dt.className = "rp-evi-d";
          dt.textContent = d.commentDate;
          q.appendChild(document.createTextNode(" "));
          q.appendChild(dt);
        }
        box.appendChild(q);
      }
      bodyEl.appendChild(box);
      hmTrack("route_evidence_shown", { comment: d.comment ? 1 : 0 });
    };
    if (evidenceCache.has(key)) { render(evidenceCache.get(key)); return; }
    fetch(spotHref(c).replace("/spot/", "/rides/by-spot/") + ".json")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const rides = (data && data.rides) || [];
        if (!rides.length) { evidenceCache.set(key, null); return; }
        const ratings = rides.map((x) => x.rating).filter((x) => typeof x === "number");
        const waits = rides.map((x) => x.wait).filter((x) => typeof x === "number" && x >= 0).sort((a, b) => a - b);
        const dateOf = (x) => String(x.ride_datetime || x.submission_time || "").slice(0, 10);
        const commented = rides
          .filter((x) => (x.comment || "").trim().length >= EVIDENCE_MIN_COMMENT)
          .sort((a, b) => (dateOf(a) < dateOf(b) ? 1 : -1));
        let comment = "", commentDate = "";
        if (commented.length) {
          const raw = commented[0].comment.trim().replace(/\s+/g, " ");
          comment = raw.length > 180 ? raw.slice(0, 179) + "…" : raw;
          commentDate = dateOf(commented[0]);
        }
        const d = {
          rating: ratings.length ? ratings.reduce((s, x) => s + x, 0) / ratings.length : null,
          waitMin: waits.length ? waits[Math.floor((waits.length - 1) / 2)] : null,
          count: rides.length,
          comment: comment,
          commentDate: commentDate,
        };
        evidenceCache.set(key, d);
        render(d);
      })
      .catch(() => {});
  }

  // The first/last-mile walk (origin -> first spot, last spot -> destination) is
  // often a city hop you'd do by transit, not on foot, and can dominate the total.
  // Split it out so the headline shows the core hitch time (first spot -> last
  // spot, incl. mid-route transfers & waits); the full time is still used for
  // routing/ranking.
  function routeEnds(rt) {
    const legs = rt.legs;
    const first = legs[0] && legs[0].mode === "walk" ? legs[0] : null;
    const last = legs.length > 1 && legs[legs.length - 1].mode === "walk" ? legs[legs.length - 1] : null;
    const endsMin = (first ? first.minutes : 0) + (last ? last.minutes : 0);
    const endsKm = (first ? first.km : 0) + (last ? last.km : 0);
    return { endsMin, endsKm, coreMin: rt.totalMin - endsMin, midWalkMin: rt.walkMin - endsMin };
  }
  // Non-bold secondary line describing how to reach/leave the hitching spots.
  function endsLabel(rt) {
    const e = routeEnds(rt);
    if (e.endsKm < 0.2) return "";
    // Too far to reasonably walk in a city -> suggest public transport.
    return e.endsKm > 3
      ? T("+ transit to start &amp; end")
      : T("+ {time} walk to start &amp; end", { time: fmtTime(e.endsMin) });
  }
  function pinIcon(kind) {
    return L.divIcon({
      className: `rp-pin rp-pin-${kind}`,
      html: `<i class="fa-solid fa-location-dot"></i>`,
      iconSize: [30, 30], iconAnchor: [15, 28],
    });
  }

  // ---- panel DOM ---------------------------------------------------------
  let panel;
  function buildPanel() {
    panel = document.createElement("div");
    panel.id = "route-panel";
    panel.hidden = true;
    panel.innerHTML = `
      <button class="rp-close" title="${T("Close")}" aria-label="${T("Close route planning")}">
        <i class="fa-solid fa-arrow-left"></i>
      </button>
      <div class="rp-fields">
        <div class="rp-field" data-field="start">
          <span class="rp-dot rp-dot-start"></span>
          <input type="text" autocomplete="off" placeholder="${T("Choose starting point, or click on the map")}" />
          <button class="rp-clear" tabindex="-1" aria-label="${T("Clear")}">&times;</button>
        </div>
        <div class="rp-field" data-field="dest">
          <span class="rp-dot rp-dot-dest"></span>
          <input type="text" autocomplete="off" placeholder="${T("Choose destination, or click on the map")}" />
          <button class="rp-clear" tabindex="-1" aria-label="${T("Clear")}">&times;</button>
        </div>
      </div>
      <button type="button" class="rp-myloc" hidden>
        <i class="fa-solid fa-location-crosshairs" aria-hidden="true"></i>
        ${T("Use my location")}
      </button>
      <button type="button" class="rp-swap" hidden>
        <i class="fa-solid fa-right-left" aria-hidden="true"></i>
        ${T("Plan the way back")}
      </button>
      <div class="rp-suggest" hidden></div>
      <div class="rp-options" hidden></div>
      <div class="rp-status" hidden></div>
      <a class="rp-planner-compare" hidden></a>
      <button type="button" class="rp-no-route-snap" hidden></button>
      <button type="button" class="rp-no-route-cta" hidden>
        <i class="fa-solid fa-thumbs-up" aria-hidden="true"></i>
        ${T("Start hitchhiking anyway")}
      </button>
      <button type="button" class="rp-no-route-add" hidden>
        <i class="fa-solid fa-location-dot" aria-hidden="true"></i>
        ${T("Know a hitchhiking spot there? Add it to the map")}
      </button>`;
    document.body.appendChild(panel);

    panel.querySelector(".rp-close").addEventListener("click", close);
    panel.querySelectorAll(".rp-field").forEach((f) => {
      const field = f.dataset.field;
      const input = f.querySelector("input");
      input.addEventListener("focus", () => { RJ.activeField = field; });
      input.addEventListener("input", () => onType(field, input.value));
      f.querySelector(".rp-clear").addEventListener("click", () => {
        input.value = ""; clearPoint(field); hideSuggest();
      });
    });
    panel.querySelector(".rp-swap").addEventListener("click", reverseRoute);
    L.DomEvent.disableClickPropagation(panel);
    L.DomEvent.disableScrollPropagation(panel);
  }

  // ---- geocode suggestions ----------------------------------------------
  let typeTimer = null;
  function onType(field, text) {
    RJ.activeField = field;
    clearTimeout(typeTimer);
    if (!text || text.length < 3 || !photon) { hideSuggest(); return; }
    typeTimer = setTimeout(() => {
      photon.geocode(text, (results) => renderSuggest(field, results || []));
    }, 300);
  }
  function renderSuggest(field, results) {
    const box = panel.querySelector(".rp-suggest");
    if (!results.length) { hideSuggest(); return; }
    box.innerHTML = "";
    results.slice(0, 5).forEach((res) => {
      const item = document.createElement("div");
      item.className = "rp-suggest-item";
      item.innerHTML = `<i class="fa-solid fa-location-dot"></i> <span>${res.html || res.name}</span>`;
      item.addEventListener("click", () => {
        const c = res.center;
        setPoint(field, [c.lat, c.lng], (res.name || "").split(",")[0] || T("Location"));
        hideSuggest();
      });
      box.appendChild(item);
    });
    box.hidden = false;
  }
  function hideSuggest() { const b = panel.querySelector(".rp-suggest"); if (b) { b.hidden = true; b.innerHTML = ""; } }

  // A hitchhiker who has just planned A to B very often needs B to A next (29% of repeat
  // loggers log a leg back toward an earlier start, two thirds the same day), and the
  // planner had no way to ask for it short of retyping both ends. Visible only while both
  // ends are set, so it never floats over an empty planner.
  function syncSwap() {
    const btn = panel && panel.querySelector(".rp-swap");
    if (btn) btn.hidden = !(RJ.start && RJ.dest);
    syncMyloc();
  }
  // #1409: sticky 50/50 arm myloc-start-v1. While the start is empty, one tap-to-locate row.
  // Location is requested only on tap, never on load (EXP-822 asked on load and did nothing).
  function syncMyloc() {
    const b = panel && panel.querySelector(".rp-myloc");
    if (!b) return;
    const want = !RJ.start && RJ.active && typeof navigator !== "undefined" && !!navigator.geolocation;
    if (!want) { b.hidden = true; return; }
    const arm = hmVariant("myloc-start-v1", ["off", "on"]);
    b.hidden = arm !== "on";
    if (!RJ._mylocShown) { RJ._mylocShown = true; hmTrack("planner_myloc_shown", { arm: arm }); }
    if (!b._wired) {
      b._wired = true;
      b.addEventListener("click", () => {
        hmTrack("planner_myloc_clicked", { arm: "on" });
        b.disabled = true;
        navigator.geolocation.getCurrentPosition((pos) => {
          b.disabled = false;
          if (RJ.start) return;
          const ll = [pos.coords.latitude, pos.coords.longitude];
          RJ._nextSrc = "myloc";
          setPoint("start", ll, T("Use my location"));
          reverseLabel("start", ll);
        }, () => {
          b.disabled = false;
          hmTrack("planner_myloc_denied", { arm: "on" });
        }, { timeout: 6000, maximumAge: 60000 });
      });
    }
  }
  function reverseRoute() {
    if (!RJ.start || !RJ.dest) return;
    hmTrack("route_reversed", {});
    clearTimeout(typeTimer);   // a pending geocode for a half-typed field must not reopen suggestions after the swap
    const from = RJ.start, to = RJ.dest;
    // Each setPoint computes once both ends exist, so write the ends directly and
    // search a single time instead of twice (the first time against a half-swapped pair).
    RJ.start = to;
    RJ.dest = from;
    fieldInput("start").value = RJ.start.label;
    fieldInput("dest").value = RJ.dest.label;
    if (RJ.startMarker) RJ.startMarker.setLatLng(RJ.start.latlng);
    if (RJ.destMarker) RJ.destMarker.setLatLng(RJ.dest.latlng);
    compute();
  }

  // ---- point setting -----------------------------------------------------
  function fieldInput(field) { return panel.querySelector(`.rp-field[data-field="${field}"] input`); }

  function setPoint(field, latlng, label) {
    if (field === "start") { RJ._startSrc = RJ._nextSrc || "other"; RJ._nextSrc = null; }
    RJ[field] = { latlng, label: label || `${latlng[0].toFixed(4)}, ${latlng[1].toFixed(4)}` };
    fieldInput(field).value = RJ[field].label;
    const marker = field === "start" ? "startMarker" : "destMarker";
    if (RJ[marker]) RJ[marker].setLatLng(latlng);
    else RJ[marker] = L.marker(latlng, { icon: pinIcon(field), zIndexOffset: 1000, interactive: false }).addTo(map);
    // Move focus to the empty field so the next map click fills it.
    RJ.activeField = RJ.start && !RJ.dest ? "dest" : RJ.dest && !RJ.start ? "start" : field === "start" ? "dest" : "start";
    syncSwap();
    if (RJ.start && RJ.dest) compute();
  }
  function clearPoint(field) {
    RJ[field] = null;
    const marker = field === "start" ? "startMarker" : "destMarker";
    if (RJ[marker]) { map.removeLayer(RJ[marker]); RJ[marker] = null; }
    RJ.activeField = field;
    syncSwap();
    clearRoutes();
  }

  // EXP-1405/1409: the planner A/B arms (sticky per visitor in localStorage, set by hmVariant on exposure),
  // attached to routing_opened and route_searched so open->search rates can be compared between arms.
  // A visitor never exposed has no key and reads 'na'; the arm is never assigned here.
  function plannerArms() {
    const read = (k) => { try { return localStorage.getItem('hm_ab_' + k) || 'na'; } catch (e) { return 'na'; } };
    return { ml: read('myloc-start-v1'), rc: read('search-route-chip-v1') };
  }

  // ---- open / close ------------------------------------------------------
  function open() {
    if (RJ.active) return;
    // Entry step of the routing funnel: opened -> searched -> found. The drop
    // between opened and searched is people who couldn't express their trip.
    hmTrack('routing_opened', plannerArms());
    RJ.active = true;
    document.body.classList.add("routing-active");
    if (!panel) buildPanel();
    panel.hidden = false;
    RJ._mylocShown = false;
    syncMyloc();
    if (typeof setSpotsVisible === "function") setSpotsVisible(false);
    map.getContainer().style.cursor = "crosshair";
    setTimeout(() => fieldInput("start").focus(), 50);
  }
  function close() {
    if (!RJ.active) return;
    RJ.active = false;
    document.body.classList.remove("routing-active");
    if (panel) panel.hidden = true;
    hideSuggest();
    clearRoutes();
    hideResultsSheet();
    ["start", "dest"].forEach(clearPoint);
    if (panel) { fieldInput("start").value = ""; fieldInput("dest").value = ""; }
    // Every mode but spots hides the spots itself; restoring them here would make
    // them reappear on top of the choropleth, the heatmap or the hitchhikers.
    const inOtherMode = typeof getMapMode === "function" && getMapMode() !== "spots";
    if (typeof setSpotsVisible === "function" && !inOtherMode) setSpotsVisible(true);
    map.getContainer().style.cursor = "";
    // Drop a shared route link so closing returns to a clean URL. The path form
    // must fall back to BASE_PATH (map.js): leaving "/dir/…" in the address bar
    // would make the next navigate() reopen the planner we just closed.
    const dirHash = location.hash.slice(1).startsWith("dir/");
    if (DIR_PATH_RE.test(routePath(location.pathname))) {
      // BASE_PATH is a top-level const in map.js: a global lexical binding, so it
      // resolves here but never as a window property.
      const home = typeof BASE_PATH === "string" ? BASE_PATH : "/";
      history.replaceState(null, "", home + location.search + (dirHash ? "" : location.hash));
    } else if (dirHash) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }

  // ---- routing + drawing -------------------------------------------------
  function clearRoutes() {
    RJ._token = {}; // stop any in-flight street upgrades from touching old layers
    [RJ.routeLayer, RJ.spotLayer, RJ.tagLayer, RJ.stopLayer].forEach((l) => { if (l) map.removeLayer(l); });
    RJ.stopLayer = null;
    RJ.routeLayer = RJ.spotLayer = RJ.tagLayer = RJ.tagMarker = null;
    RJ.routes = [];
    // Any fallback search still downloading its graph must not draw onto a map
    // the user has since cleared or navigated away from.
    RJ.searchToken = null;
    disableRoutePanePointerEvents();
    const sheet = resultsSheet();
    const opts = sheet && sheet.querySelector(".rp-options");
    if (opts) opts.innerHTML = "";
    const compare = panel && panel.querySelector(".rp-planner-compare");
    if (compare) compare.hidden = true;
    const noRouteCta = panel && panel.querySelector(".rp-no-route-cta");
    if (noRouteCta) { noRouteCta.hidden = true; noRouteCta.onclick = null; }
    const noRouteAdd = panel && panel.querySelector(".rp-no-route-add");
    if (noRouteAdd) { noRouteAdd.hidden = true; noRouteAdd.onclick = null; }
    const noRouteSnap = panel && panel.querySelector(".rp-no-route-snap");
    if (noRouteSnap) { noRouteSnap.hidden = true; noRouteSnap.onclick = null; }
    setStatus(null);
  }
  // IDEAS #964: visitors who arrive from a Hitchwiki article (ref=wiki*) are the audience
  // that reads route advice; offer them the experimental planner for the same trip.
  // Shown only on a found route, only for wiki referrals, so no other visitor sees it.
  // IDEAS #1045: on a no-route result the experimental planner (any A to B road route plus nearest
  // known spots) is strictly more than the person gets here, so every visitor is offered it
  // (`noRoute`), not just wiki referrals. Own ref and exposure event keep the arms separable.
  function showPlannerCompare(from, to, noRoute) {
    const a = panel && panel.querySelector(".rp-planner-compare");
    if (!a || !from || !to) return;
    if (noRoute) {
      a.href = "/hitchhiking-routing-gang?a=" + from[0].toFixed(4) + "," + from[1].toFixed(4) +
        "&b=" + to[0].toFixed(4) + "," + to[1].toFixed(4) + "&ref=route_none";
      a.textContent = T("Experimental: try the new route planner for this trip"); // English only, like the other links
      a.hidden = false;
      hmTrack("route_none_planner_link_exposure");
      return;
    }
    let wiki = false;
    // base.html strips ?ref= from the address bar after reading it, so the live value is hmLandingRef.
    wiki = (window.hmLandingRef || "").indexOf("wiki") === 0;
    let ref = "wiki_route";
    if (!wiki) {
      // IDEAS #1210: everyone else gets the link in a stable 50% arm (per-browser coin), so we can
      // tell whether strangers ever test the planner. Both arms are counted.
      let arm = null;
      try { arm = localStorage.getItem("planner-link-arm-v1"); } catch (e) {}
      if (arm !== "on" && arm !== "off") {
        arm = Math.random() < 0.5 ? "on" : "off";
        try { localStorage.setItem("planner-link-arm-v1", arm); } catch (e) {}
      }
      hmTrack("planner_compare_arm", { arm: arm });
      if (arm !== "on") return;
      ref = "route_found";
    }
    a.href = "/hitchhiking-routing-gang?a=" + from[0].toFixed(4) + "," + from[1].toFixed(4) +
      "&b=" + to[0].toFixed(4) + "," + to[1].toFixed(4) + "&ref=" + ref;
    a.textContent = T("Experimental: compare with the new route planner"); // English only, like the ride-page link
    a.hidden = false;
    hmTrack("planner_compare_exposure");
  }
  function setStatus(msg) {
    const s = panel && panel.querySelector(".rp-status");
    if (!s) return;
    if (!msg) { s.hidden = true; s.textContent = ""; } else { s.hidden = false; s.textContent = msg; }
  }

  function compute() {
    if (!RJ.router) { setStatus(T("Loading route data…")); return; }
    if (!RJ.start || !RJ.dest) return;
    hideSuggest();
    clearRoutes();
    setStatus(T("Finding routes…"));
    // Defer so "Finding routes…" paints before the (sync) search runs. Cancel any
    // pending compute so two quick clicks can't both draw and orphan a layer.
    clearTimeout(RJ._computeTimer);
    const search = RJ.searchToken = {};   // a later compute() invalidates this one
    RJ._computeTimer = setTimeout(() => {
      const from = RJ.start.latlng, to = RJ.dest.latlng;
      logRouteRequest(from, to);   // record which route was asked for (server has no other signal)
      // Coordinates stay out of Umami (the server CSV has them); the straight-line
      // distance is what tells us whether people plan city hops or continents.
      // EXP-1672: spn = the spot-plan-nudge arm of a session that became eligible (control|show), else na,
      // so route searches per eligible session can be compared between arms, not only clicks in one arm.
      let spn = 'na';
      try { spn = sessionStorage.getItem('hm_spot_plan_nudge_elig') || 'na'; } catch (e) { /* storage blocked */ }
      hmTrack('route_searched', { km: Math.round(haversineKm(from, to)), start_src: RJ._startSrc || 'other', spn: spn, ...plannerArms() });
      const res = alternatives(RJ.router, from, to, DEFAULT_MAX_WALK, 3, 0.6);
      clearRoutes(); // drop anything a previous run left before drawing fresh
      if (res.length) {
        // Splitting the outcome by graph matters: a route that only exists in the
        // one-off graph rests on a single logged ride, so a high share of these
        // means the repeatable graph is too sparse to be the primary answer.
        hmTrack('route_found', { graph: 'repeatable', options: res.length });
        logRouteOutcome('found', 'repeatable', res.length);
        showPlannerCompare(from, to);
        showRoutes(res);
        return;
      }

      // Nothing repeats between these points. Retry on the one-off graph before
      // giving up — a corridor one hitchhiker logged once still beats nothing.
      // (clearRoutes above cancelled the token; this search is still the live one.)
      RJ.searchToken = search;
      setStatus(T("No repeatable route — checking one-off rides…"));
      loadFallbackRouter().then((FB) => {
        if (search !== RJ.searchToken) { hmTrack('route_search_superseded', {}); return; }   // superseded while downloading
        const alt = FB ? alternatives(FB, from, to, DEFAULT_MAX_WALK, 3, 0.6) : [];
        clearRoutes();
        if (!alt.length) {
          // The failure mode is the actionable part: which end (or the middle)
          // has too little logged data is what says where to recruit rides.
          const reason = diagnoseNoRouteReason(FB || RJ.router, from, to, DEFAULT_MAX_WALK);
          // Where recruiting rides would help: the uncovered end(s), rounded to a 0.1° cell
          // (~10 km, a district not an address) so repeats are countable without
          // recording anyone's exact start or destination.
          const cell = (pt) => pt[0].toFixed(1) + "," + pt[1].toFixed(1);
          const props = { reason: reason };
          if (reason === "start-uncovered" || reason === "both-uncovered") props.start_cell = cell(from);
          if (reason === "dest-uncovered" || reason === "both-uncovered") props.dest_cell = cell(to);
          const gp = FB && FB.lastGap;
          if (reason === "gap-in-middle" && gp) { props.gap_cell = gp.lat.toFixed(1) + "," + gp.lon.toFixed(1); props.gap_km = Math.round(gp.km / 10) * 10; }
          // #1708 Check 1: about a third of gap-in-middle events had no gap_km. Say why: the one-off
          // graph failed to load, or every route found was dropped by the detour cap.
          if (reason === "gap-in-middle" && !gp) props.gap_why = !FB ? "no-fallback" : (FB.lastCapped ? "detour-capped" : "unknown");
          if (!FB) props.fb_err = RJ.fallback.err || "none";
          hmTrack('route_none', props);
          logRouteOutcome('none', '', 0, reason);
          setStatus(diagnoseNoRoute(FB || RJ.router, from, to, DEFAULT_MAX_WALK, !!FB));
          showNoRouteStartAction(from);
          showNoRouteAddSpotAction(reason, from, to);
          showNoRouteSnapAction(FB || RJ.router, reason, from, to);
          showPlannerCompare(from, to, true);
          showNoRouteRoad(from, to);
          showNoRouteCountry(reason, from, to);
          return;
        }
        hmTrack('route_found', { graph: 'oneoff', options: alt.length });
        logRouteOutcome('found', 'oneoff', alt.length);
        showPlannerCompare(from, to);
        showRoutes(alt);
      });
    }, 30);
  }

  function showRoutes(res) {
    setStatus(null);
    // Show fastest by core (hitching) time first — that's the headline figure,
    // so ordering, colours and deltas all stay consistent.
    res.sort((a, b) => routeEnds(a).coreMin - routeEnds(b).coreMin);
    RJ.routes = res;
    const token = {};
    RJ._token = token;      // invalidates any in-flight street upgrades
    drawRoutes();
    renderOptions();
    highlight(0);
    upgradeAllToStreets(token);
    updateShareUrl();       // make this search shareable (#dir/from/to)
    showRouteFeedback();
    showRouteReminder();
    showWikiExit();
    showRouteDaylight();
    showRouteDriver();
    showPresentationFeedback();
  }

  // IDEAS #1317 (routing-gang phase B): "Dark around HH:MM, likely about X km today" under the result,
  // from the same model as /hitchhiking-routing-gang (RGChain.timeModel/reach/sunset). Stable 50% arm
  // route-daylight-v1; both arms are counted. Departure = now if 05:00-15:00 local, else 08:00.
  function showRouteDaylight() {
    try {
      const C = window.RGChain;
      const sheet = resultsSheet();
      const old = sheet && sheet.querySelector(".rp-daylight");
      if (old) old.remove();
      if (!C || !sheet || !RJ.routes || !RJ.routes[0] || !RJ.start) return;
      let arm = null;
      try { arm = localStorage.getItem("route-daylight-v1"); } catch (e) {}
      if (arm !== "on" && arm !== "off") {
        arm = Math.random() < 0.5 ? "on" : "off";
        try { localStorage.setItem("route-daylight-v1", arm); } catch (e) {}
      }
      if (arm !== "on") return;
      const rt = RJ.routes[0];
      const km = rt.carKm;
      const driveMin = rt.legs.filter((l) => l.mode === "car").reduce((s, l) => s + l.minutes, 0);
      if (!(km > 0) || !(driveMin > 0)) return;
      const now = new Date();
      const h = now.getHours() + now.getMinutes() / 60;
      const leave = new Date(now);
      if (h < 5 || h >= 15) { if (h >= 15) leave.setDate(leave.getDate() + 1); leave.setHours(8, 0, 0, 0); }
      const a = RJ.start.latlng;
      const s = C.sunset(a[0], a[1], leave.getTime());
      if (!s || s.polar) return;
      const darkMs = s.ms + 30 * 6e4;
      const avail = (darkMs - leave.getTime()) / 6e4;
      if (!(avail > 0)) return;
      const legModel = C.modelFromLegs ? C.modelFromLegs(rt.legs) : null;  // #1325: the route's own waits
      const r = C.reach(legModel || C.timeModel([], km, driveMin), avail);
      const all = r.likely >= km - 1;
      const clock = new Date(s.ms).toLocaleTimeString(window.__LANG__ || [], { hour: "2-digit", minute: "2-digit" });
      const box = document.createElement("div");
      box.className = "rp-daylight";
      box.style.cssText = "margin:8px 12px;font-size:14px";
      box.textContent = all
        ? T("Likely there before dark (sunset {clock})", { clock: clock })
        : T("Dark around {clock} · likely about {km} km before then", { clock: clock, km: Math.round(r.likely) });
      const anchor = sheet.querySelector(".rp-addon-anchor") || sheet.querySelector(".rp-options");
      if (!anchor) return;
      anchor.insertAdjacentElement("beforebegin", box);
      hmTrack("route_daylight_shown", { arm: arm, reach_all: all, waits: legModel ? "route" : "flat", lang: (typeof window !== "undefined" && window.__LANG__) || "en" });
    } catch (e) { /* must never break routing */ }
  }

  // IDEAS #1327 (routing-gang phase B, driver side): a "🚗 I'm driving" button under the result lists the map's
  // spots within 2 km of the highlighted road, newest ride first (RGChain.driverList), so a driver can see where
  // to pick someone up. Stable 50% arm route-drive-v1; both arms are counted via route_drive_shown.
  function showRouteDriver(tries, seq) {
    try {
      if (!tries) RJ._driveSeq = (RJ._driveSeq || 0) + 1;
      seq = seq || RJ._driveSeq;
      if (seq !== RJ._driveSeq) return;  // a newer search superseded this retry
      const C = window.RGChain;
      const sheet = resultsSheet();
      const old = sheet && sheet.querySelector(".rp-drive");
      if (old) old.remove();
      if (!C || !C.driverList || !sheet || !RJ.routes || !RJ.routes[0] || !RJ.start) return;
      if (!window.allMarkers || !window.allMarkers.length) {  // spots still loading: retry for ~10 s
        if ((tries || 0) < 10) setTimeout(() => showRouteDriver((tries || 0) + 1, seq), 1000);
        return;
      }
      let arm = null;
      // #1333: a pledged driver arriving via the "Driving somewhere?" link always sees the button, as its own arm,
      // and never touches the stored route-drive-v1 assignment.
      const pledged = (window.hmLandingRef || "").indexOf("pledge_drive") === 0;
      if (pledged) arm = "pledge";
      else try { arm = localStorage.getItem("route-drive-v1"); } catch (e) {}
      if (!pledged && arm !== "on" && arm !== "off") {
        arm = Math.random() < 0.5 ? "on" : "off";
        try { localStorage.setItem("route-drive-v1", arm); } catch (e) {}
      }
      const anchor = sheet.querySelector(".rp-addon-anchor") || sheet.querySelector(".rp-options");
      if (!anchor) return;
      // #1545: of the "on" arm, half see the box directly above the Start CTA (top) instead of under the options.
      const pos = arm === "on" ? hmVariant("route-drive-pos-v1", ["bottom", "top"]) : "bottom";
      window.__routeDrivePos = pos;
      hmTrack("route_drive_shown", { arm: arm, pos: pos, lang: (typeof window !== "undefined" && window.__LANG__) || "en" });
      if (arm !== "on" && arm !== "pledge") return;
      const box = document.createElement("div");
      box.className = "rp-drive";
      box.style.cssText = "margin:8px 12px;font-size:14px";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = T("🚗 I'm driving");
      btn.title = T("Spots along this road where hitchhikers have recently been picked up");
      const list = document.createElement("div");
      list.style.display = "none";
      box.appendChild(btn); box.appendChild(list);
      let built = false;
      btn.addEventListener("click", () => {
        const open = list.style.display === "none";
        list.style.display = open ? "block" : "none";
        hmTrack("route_drive_toggled", { open: open, arm: arm, pos: pos });
        if (!open || built) return;
        built = true;
        const rt = RJ.routes[RJ.highlight || 0] || RJ.routes[0];
        const line = [].concat(...rt.legs.map((l, li) => (l.mode === "car" && rt._layers && rt._layers[li]
          ? rt._layers[li].getLatLngs().map((q) => [q.lat, q.lng]) : [])));
        if (line.length < 2) { list.textContent = T("No spots found"); return; }
        const cum = [0];
        for (let k = 1; k < line.length; k++) cum.push(cum[k - 1] + haversineKm(line[k - 1], line[k]));
        let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
        line.forEach((q) => { la0 = Math.min(la0, q[0]); la1 = Math.max(la1, q[0]); lo0 = Math.min(lo0, q[1]); lo1 = Math.max(lo1, q[1]); });
        const m = 0.03;
        const spots = [];
        for (const mk of window.allMarkers) {
          const d = mk.options && mk.options._data;
          if (d && d.lat >= la0 - m && d.lat <= la1 + m && d.lon >= lo0 - m && d.lon <= lo1 + m) spots.push(d);
        }
        const step = Math.max(1, Math.round(line.length / 300));
        const sl = [], sc = [];
        line.forEach((q, k) => { if (k % step === 0 || k === line.length - 1) { sl.push(q); sc.push(cum[k]); } });
        const rows = C.driverList(C.nearRoute(spots, sl, sc, 2), Date.now(), 2).slice(0, 8);
        if (!rows.length) { list.textContent = T("No spots found"); return; }
        rows.forEach((r) => {
          const div = document.createElement("div");
          div.appendChild(spotLink([r.s.lat, r.s.lon]));
          div.appendChild(document.createTextNode(" · km " + Math.round(r.at) + (r.ageDays === null ? "" : " · " + Math.round(r.ageDays) + " d")));
          div.addEventListener("click", () => hmTrack("route_drive_spot_click", { arm: arm }));
          list.appendChild(div);
        });
      });
      const topAnchor = pos === "top" ? sheet.querySelector(".rp-start-cta") : null;
      (topAnchor || anchor).insertAdjacentElement("beforebegin", box);
    } catch (e) { /* must never break routing */ }
  }

  // IDEAS #1388 (routing-gang phase B): link the start city's Hitchwiki "<direction> towards ..." section that
  // faces the destination. Human-written leaving-town advice, no new prose by us. English only (wiki page is English).
  // 50/50 arm route-wiki-exit-v1; row only when the start is within 12 km of an indexed city with a matching heading.
  function showWikiExit() {
    try {
      const sheet = resultsSheet();
      if (!sheet || !RJ.start || !RJ.dest || !window.WikiExit) return;
      // #1392: shown in every UI language (heading text is the English wiki's); events tagged with lang.
      const lang = (document.documentElement.lang || "en").slice(0, 2).toLowerCase();
      const old = sheet.querySelector(".rp-wikiexit");
      if (old) old.remove();
      const from = RJ.start.latlng, to = RJ.dest.latlng;
      const arm = "on";  // #1390: arm dropped (too little traffic to split); events keep arm:"on" for comparability
      fetch("/static/wiki_exits.json").then((r) => r.json()).then((cities) => {
        const hit = window.WikiExit.pick(cities, from, to, 12);
        if (!hit) return;
        hmTrack("route_wiki_exit_eligible", { arm: arm, lang: lang });
        const fb = sheet.querySelector(".rp-addon-anchor") || sheet.querySelector(".rp-options");
        if (!fb || sheet.querySelector(".rp-wikiexit")) return;
        const row = document.createElement("div");
        row.className = "rp-wikiexit";
        row.style.cssText = "margin:8px 12px;font-size:14px";
        const a = document.createElement("a");
        a.href = hit.url; a.target = "_blank"; a.rel = "noopener";
        a.textContent = hit.heading;
        row.appendChild(document.createTextNode(hit.title + ": "));
        row.appendChild(a);
        row.appendChild(document.createTextNode(" (Hitchwiki)"));
        a.addEventListener("click", () => hmTrack("route_wiki_exit_clicked", { arm: arm, lang: lang }));
        fb.insertAdjacentElement("beforebegin", row);
        hmTrack("route_wiki_exit_shown", { arm: arm, lang: lang });
      }).catch(() => {});
    } catch (e) { /* must never break routing */ }
  }

  // IDEAS #1480: "remind me the day I leave". A calendar file (no server, no personal data) whose event
  // links back to this route with ref=trip_reminder. Merge held to 2026-11-24 (route-result freeze).
  function showRouteReminder() {
    try {
      const sheet = resultsSheet();
      const anchor = sheet && (sheet.querySelector(".rp-addon-anchor") || sheet.querySelector(".rp-options"));
      if (!anchor || !RJ.start || !RJ.dest) return;
      const old = sheet.querySelector(".rp-reminder");
      if (old) old.remove();
      const f = RJ.start.latlng, t = RJ.dest.latlng;
      const row = document.createElement("div");
      row.className = "rp-reminder";
      row.style.cssText = "margin:8px 12px;font-size:14px";
      row.innerHTML = `<span>${T("Remind me the day I leave")}</span>
        <input type="date" class="rp-reminder-date" style="margin-left:8px">
        <button type="button" class="rp-reminder-go">${T("Save")}</button>`;
      row.querySelector(".rp-reminder-go").onclick = () => {
        const d = row.querySelector(".rp-reminder-date").value;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
        const url = `${location.origin}/dir/${f[0].toFixed(5)},${f[1].toFixed(5)}/${t[0].toFixed(5)},${t[1].toFixed(5)}?ref=trip_reminder`;
        const ymd = d.replace(/-/g, "");
        const next = new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10).replace(/-/g, "");
        const esc = (x) => String(x).replace(/[\\;,]/g, (m) => "\\" + m).replace(/\r?\n/g, " ");
        const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Hitchwiki Maps//reminder//EN", "BEGIN:VEVENT",
          `UID:${ymd}-${f[0].toFixed(3)}${f[1].toFixed(3)}-${t[0].toFixed(3)}${t[1].toFixed(3)}@maps.hitchwiki.org`,
          `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
          `DTSTART;VALUE=DATE:${ymd}`, `DTEND;VALUE=DATE:${next}`,
          `SUMMARY:${esc("Hitchhike " + ((RJ.start.label || "A").split(",")[0]) + " → " + ((RJ.dest.label || "B").split(",")[0]))}`,
          `DESCRIPTION:${esc(url)}`, `URL:${url}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
        a.download = "hitchhike-reminder.ics";
        document.body.appendChild(a); a.click(); a.remove();
        hmTrack("route_reminder_saved", { lang: document.documentElement.lang || "" });
      };
      anchor.insertAdjacentElement("afterend", row);
      hmTrack("route_reminder_shown");
    } catch (e) { /* must never break routing */ }
  }

  // English only for now (like the planner-compare link): translations follow if the ask earns answers.
  // Routing-gang phase B (Till 2026-11-09): anonymous on-page ask under the result. A vote is an
  // Umami event plus a server row (coordinates, vote, optional text; no user id). Once per route.
  function showRouteFeedback() {
    const sheet = resultsSheet();
    const opts = sheet && sheet.querySelector(".rp-options");
    if (!opts || !RJ.start || !RJ.dest) return;
    const old = sheet.querySelector(".rp-feedback");
    if (old) old.remove();
    const from = RJ.start.latlng, to = RJ.dest.latlng;
    // Till 2026-11-23 ("feedback needs to be more prominent"): measured on a 390x800 phone, the sheet opens showing
    // only the "Routes" head and the Start button; EXP-1347's "top" arm sat at y≈755 (behind the bottom nav) and
    // "control" at y≈1960. Only ~15% of people who got a route ever saw the ask. It is now a slim pill right under the
    // "Routes" head (≈40 px, the Start button stays in view), seen the moment a route appears. Inside the head row it
    // wrapped the long "Going with someone?" share label onto a second line (+75 px). The comment box opens under the
    // pill only after a vote. The placement test ends: arm is "head" for everyone.
    const box = document.createElement("div");
    box.className = "rp-feedback rp-fb-inline";
    box.innerHTML = `<span class="rp-fb-q">${T("Good route?")}</span>
      <button type="button" data-v="up" aria-label="${T("Yes")}" title="${T("Is this a good hitchhiking route?")}">👍</button>
      <button type="button" data-v="down" aria-label="${T("No")}" title="${T("Is this a good hitchhiking route?")}">👎</button>`;
    const moreCard = document.createElement("div");
    moreCard.className = "rp-feedback-card rp-fb-more-card";
    moreCard.hidden = true;
    moreCard.innerHTML = `<div class="rp-feedback-more">
        <textarea maxlength="300" rows="2" placeholder="${T("What would you change? (optional)")}"></textarea>
        <button type="button" class="rp-feedback-send">${T("Send")}</button>
      </div>`;
    const oldMore = sheet.querySelector(".rp-fb-more-card");
    if (oldMore) oldMore.remove();
    const fbArm = "head";
    // The reminder / daylight / wiki / driver add-ons used to position themselves around the ask, which sat after
    // the route list. They now anchor on this empty marker in that same spot, so moving the ask up does not drag
    // them above the Start button.
    const oldAnchor = sheet.querySelector(".rp-addon-anchor");
    if (oldAnchor) oldAnchor.remove();
    const addonAnchor = document.createElement("div");
    addonAnchor.className = "rp-addon-anchor";
    opts.insertAdjacentElement("afterend", addonAnchor);
    const head = sheet.querySelector(".rp-sheet-head");
    if (head) head.insertAdjacentElement("afterend", box);
    else opts.insertAdjacentElement("beforebegin", box);
    box.insertAdjacentElement("afterend", moreCard);
    // Denominator the vote rate never had: the box actually scrolled into view (once per box).
    try {
      if (window.IntersectionObserver) {
        const io = new IntersectionObserver((es) => {
          if (es.some((e) => e.isIntersecting)) { io.disconnect(); hmTrack("route_feedback_seen", { arm: fbArm, lang: document.documentElement.lang || "" }); }
        }, { threshold: 0.6 });
        io.observe(box);
      }
    } catch (e) { /* analytics must never break routing */ }
    let vote = null;
    const post = (text) => {
      try {
        const body = JSON.stringify({
          slat: +from[0].toFixed(3), slon: +from[1].toFixed(3),
          dlat: +to[0].toFixed(3), dlon: +to[1].toFixed(3),
          vote: vote, text: text || "",
          // #1370: same test as base.html's auto flag, so headless checks/crawlers stay out of the eval set.
          auto: (navigator.webdriver === true || /HeadlessChrome/.test(navigator.userAgent)) ? 1 : 0,
        });
        if (navigator.sendBeacon) navigator.sendBeacon("/log-route-feedback", new Blob([body], { type: "application/json" }));
      } catch (e) { /* feedback must never break routing */ }
    };
    box.querySelectorAll("button[data-v]").forEach((b) => {
      b.onclick = () => {
        if (vote) return;
        vote = b.dataset.v;
        hmTrack("route_feedback", { vote: vote, arm: fbArm, lang: document.documentElement.lang || "" });
        // Same event/payload as the retired "Would you hitchhike this way?" tap (#1237), so EXP-1242/1243 series continue.
        try {
          const cell = (ll) => (Math.round(ll[0] * 2) / 2) + "," + (Math.round(ll[1] * 2) / 2);
          let prior = "no";
          try { prior = parseInt(localStorage.getItem("hm_journeys_started") || "0", 10) > 0 ? "yes" : "no"; } catch (e) {}
          const picked = sheet.querySelector(".rp-intent .rp-intent-selected");
          hmTrack("route_judged", { answer: vote === "up" ? "yes" : "no", of: RJ.routes.length, a_cell: cell(from), b_cell: cell(to), prior: prior, intent: (picked && picked.dataset.intent) || "none", ref: (window.hmLandingRef || "").slice(0, 40) });
        } catch (e) { /* analytics must never break routing */ }
        post("");
        markFeedbackPicked(box, b);
        // Till 2026-11-24: a 👎 asks what is wrong with one tap (see LABEL_REASONS).
        if (vote === "down" && !moreCard.querySelector(".rp-fb-reasons")) {
          const q = document.createElement("div");
          q.className = "rp-fb-q"; q.textContent = T("What's wrong with it?");
          const chips = reasonChips("result", (reason) => {
            hmTrack("route_label", { source: "result", answer: "down", reason: reason });
            postLabel(from, to, "result", "down", reason, "");
          });
          moreCard.insertBefore(chips, moreCard.firstChild);
          moreCard.insertBefore(q, chips);
        }
        moreCard.hidden = false;
      };
    });
    moreCard.querySelector(".rp-feedback-send").onclick = () => {
      const text = (moreCard.querySelector("textarea").value || "").trim();
      if (text) { hmTrack("route_feedback_text"); post(text); }
      feedbackThanks(moreCard);
    };
  }

  // Till 2026-11-24 ("collect better feedback from the app for our routing algo"): a bare 👍/👎 plus an empty text
  // box gave 2 votes and 0 texts in 28 d, so it labels nothing. Two changes: (1) a 👎 opens one-tap reasons, so a vote
  // says *what* is wrong; (2) after a journey that followed a planned route, one ask "how did it go?" to people who
  // actually travelled it. Rows go to logs/route_labels.csv (rounded coordinates, fixed codes, optional text, no id).
  const LABEL_REASONS = [
    ["first_spot", "Bad first spot"],
    ["walking", "Too much walking"],
    ["detour", "Detour or wrong way"],
    ["spot_bad", "A suggested spot doesn't work"],
    ["elsewhere", "Got rides from other spots", "trip"],
    ["other", "Something else"],
  ];
  function postLabel(from, to, source, answer, reason, text) {
    try {
      const r3 = (n) => +(+n).toFixed(3);
      const body = JSON.stringify({
        slat: r3(from[0]), slon: r3(from[1]), dlat: r3(to[0]), dlon: r3(to[1]),
        aspect: "label", source: source, answer: answer, reason: reason || "", text: text || "",
        auto: (navigator.webdriver === true || /HeadlessChrome/.test(navigator.userAgent)) ? 1 : 0,
      });
      if (navigator.sendBeacon) navigator.sendBeacon("/log-route-feedback", new Blob([body], { type: "application/json" }));
    } catch (e) { /* feedback must never break routing */ }
  }
  function reasonChips(source, onPick) {
    const wrap = document.createElement("div");
    wrap.className = "rp-fb-reasons";
    LABEL_REASONS.filter((r) => !r[2] || r[2] === source).forEach((r) => {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.reason = r[0]; b.textContent = T(r[1]);
      b.onclick = () => {
        if (wrap.dataset.done) return;
        wrap.dataset.done = "1";
        wrap.querySelectorAll("button").forEach((x) => { x.disabled = true; x.classList.toggle("rp-fb-picked", x === b); });
        onPick(r[0]);
      };
      wrap.appendChild(b);
    });
    return wrap;
  }

  // After-trip ask. inride.js writes hmTripAsk when a journey with a planner tag ends and fires "hm:trip-ask"; the ask
  // waits until the success / sign-up overlays are closed, so it never stacks on them. Once per planned route.
  const TRIP_ASK_KEY = "hmTripAsk";
  function overlayOpen() {
    return Array.prototype.some.call(document.querySelectorAll('[id$="-overlay"], #hm-consent'), (el) => {
      if (!el.getClientRects().length) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden";
    });
  }
  function readTripAsk() {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem(TRIP_ASK_KEY) || "null"); } catch (e) { return null; }
    if (!rec || !Array.isArray(rec.from) || !Array.isArray(rec.to) || !isFinite(rec.ts)) return null;
    if (rec.from.concat(rec.to).some((n) => !isFinite(n))) return null;
    if (Date.now() - rec.ts > 3 * 86400000) { try { localStorage.removeItem(TRIP_ASK_KEY); } catch (e) {} return null; }
    return rec;
  }
  let tripAskWaiting = false;
  function maybeShowTripAsk() {
    if (tripAskWaiting || document.querySelector(".rp-trip-ask") || !readTripAsk()) return;
    tripAskWaiting = true;
    let tries = 0;
    const tick = () => {
      if (overlayOpen() && tries++ < 450) { setTimeout(tick, 2000); return; }
      tripAskWaiting = false;
      const rec = readTripAsk();
      if (rec && !document.querySelector(".rp-trip-ask")) showTripAsk(rec);
    };
    setTimeout(tick, 1500);
  }
  function showTripAsk(rec) {
    const done = () => { try { localStorage.removeItem(TRIP_ASK_KEY); } catch (e) {} };
    const card = document.createElement("div");
    card.className = "rp-feedback-card rp-trip-ask";
    card.setAttribute("role", "dialog");
    card.innerHTML = `<button type="button" class="rp-trip-close" aria-label="${T("Close")}">×</button>
      <div class="rp-fb-q">${T("You planned this trip on the map. How did the route work?")}</div>
      <div class="rp-fb-btns">
        <button type="button" data-v="up">${T("Worked")}</button>
        <button type="button" data-v="partly">${T("Partly")}</button>
        <button type="button" data-v="down">${T("Didn't work")}</button>
      </div>`;
    document.body.appendChild(card);
    hmTrack("route_trip_ask_shown", { legs: rec.legs || 0, src: rec.src === "form" ? "form" : "journey" });
    card.querySelector(".rp-trip-close").onclick = () => {
      done(); card.remove();
      hmTrack("route_trip_ask_dismissed", {});
    };
    let answer = null;
    card.querySelectorAll("button[data-v]").forEach((b) => {
      b.onclick = () => {
        if (answer) return;
        answer = b.dataset.v;
        done();
        markFeedbackPicked(card, b);
        hmTrack("route_label", { source: "trip", answer: answer, reason: "none" });
        postLabel(rec.from, rec.to, "trip", answer, "", "");
        if (answer === "up") { setTimeout(() => { feedbackThanks(card); setTimeout(() => card.remove(), 1800); }, 400); return; }
        card.appendChild(reasonChips("trip", (reason) => {
          hmTrack("route_label", { source: "trip", answer: answer, reason: reason });
          postLabel(rec.from, rec.to, "trip", answer, reason, "");
        }));
        const more = document.createElement("div");
        more.className = "rp-feedback-more";
        more.innerHTML = `<textarea maxlength="300" rows="2" placeholder="${T("Where did you actually get rides? (optional)")}"></textarea>
          <button type="button" class="rp-feedback-send">${T("Send")}</button>`;
        card.appendChild(more);
        more.querySelector(".rp-feedback-send").onclick = () => {
          const text = (more.querySelector("textarea").value || "").trim();
          if (text) { hmTrack("route_label_text", { source: "trip" }); postLabel(rec.from, rec.to, "trip", answer, "text", text); }
          feedbackThanks(card);
          setTimeout(() => card.remove(), 1800);
        };
      };
    });
  }

  // Till 2026-11-23: the route ask was a line of plain text with two bare emoji (2 votes from 47 people who saw it
  // in 12 days). Both asks now share one card: a bordered box, a bold question, and labelled Yes/No buttons.
  function buildFeedbackCard(cls, question, placeholder) {
    const box = document.createElement("div");
    box.className = "rp-feedback-card " + cls;
    box.innerHTML = `<div class="rp-fb-q">${question}</div>
      <div class="rp-fb-btns">
        <button type="button" data-v="up"><span aria-hidden="true">👍</span> ${T("Yes")}</button>
        <button type="button" data-v="down"><span aria-hidden="true">👎</span> ${T("No")}</button>
      </div>
      <div class="rp-feedback-more" hidden>
        <textarea maxlength="300" rows="2" placeholder="${placeholder}"></textarea>
        <button type="button" class="rp-feedback-send">${T("Send")}</button>
      </div>`;
    return box;
  }
  function markFeedbackPicked(box, picked) {
    box.querySelectorAll("button[data-v]").forEach((x) => { x.disabled = true; x.classList.toggle("rp-fb-picked", x === picked); });
  }
  function feedbackThanks(box) {
    box.classList.add("rp-fb-done");
    box.innerHTML = `<div class="rp-fb-thanks"><span aria-hidden="true">✓</span> ${T("Thanks!")}</div>`;
  }

  // Till 2026-11-23: a second, separate ask about how the result is *shown* (labels, map lines, the list), so a
  // 👎 on presentation is not read as a 👎 on the route itself. It sits at the bottom of the results, i.e. it is
  // asked after someone has looked through the options. Same anonymous beacon, tagged aspect=presentation, which
  // the server logs to its own file (logs/route_presentation_feedback.csv).
  function showPresentationFeedback() {
    try {
      const sheet = resultsSheet();
      const body = sheet && sheet.querySelector(".sheet-body");
      if (!body || !body.querySelector(".rp-options") || !RJ.start || !RJ.dest) return;
      const old = body.querySelector(".rp-feedback-ui");
      if (old) old.remove();
      const from = RJ.start.latlng, to = RJ.dest.latlng;
      const box = buildFeedbackCard("rp-feedback-ui", T("Is this route easy to understand?"), T("What was confusing or missing? (optional)"));
      body.appendChild(box);
      const lang = document.documentElement.lang || "";
      if (window.IntersectionObserver) {
        const io = new IntersectionObserver((es) => {
          if (es.some((e) => e.isIntersecting)) { io.disconnect(); hmTrack("route_ui_feedback_seen", { lang: lang }); }
        }, { threshold: 0.6 });
        io.observe(box);
      }
      let vote = null;
      const post = (text) => {
        try {
          const payload = JSON.stringify({
            slat: +from[0].toFixed(3), slon: +from[1].toFixed(3),
            dlat: +to[0].toFixed(3), dlon: +to[1].toFixed(3),
            vote: vote, text: text || "", aspect: "presentation",
            auto: (navigator.webdriver === true || /HeadlessChrome/.test(navigator.userAgent)) ? 1 : 0,
          });
          if (navigator.sendBeacon) navigator.sendBeacon("/log-route-feedback", new Blob([payload], { type: "application/json" }));
        } catch (e) { /* feedback must never break routing */ }
      };
      const more = box.querySelector(".rp-feedback-more");
      box.querySelectorAll("button[data-v]").forEach((b) => {
        b.onclick = () => {
          if (vote) return;
          vote = b.dataset.v;
          hmTrack("route_ui_feedback", { vote: vote, lang: lang });
          post("");
          markFeedbackPicked(box, b);
          more.hidden = false;
        };
      });
      box.querySelector(".rp-feedback-send").onclick = () => {
        const text = (box.querySelector("textarea").value || "").trim();
        if (text) { hmTrack("route_ui_feedback_text"); post(text); }
        feedbackThanks(box);
      };
    } catch (e) { /* must never break routing */ }
  }

  // The same diagnosis as diagnoseNoRoute(), reduced to one of four fixed labels
  // for analytics. Kept separate from the prose so the wording can be reworded
  // freely without silently splitting an event into two categories.
  function diagnoseNoRouteReason(R, start, dest, maxWalk) {
    const startCovered = spotsNear(R, start, maxWalk).length > 0;
    const destCovered = spotsNear(R, dest, maxWalk).length > 0;
    if (!startCovered && !destCovered) return 'both-uncovered';
    if (!startCovered) return 'start-uncovered';
    if (!destCovered) return 'dest-uncovered';
    return 'gap-in-middle';
  }

  // A missing route is missing evidence, not proof that the trip cannot be
  // hitchhiked. Test whether letting the person enter the normal journey flow
  // from their searched origin recovers intent that the planner would otherwise
  // strand. Variant is encoded in fixed event names so aggregate analytics never
  // need an event-data query (which would expose session ids and route URLs).
  // `origin` is the [lat, lon] the search actually ran from, captured in compute()
  // before the fallback-router download. Don't read RJ.start here: that download
  // is async, and a user who closes or edits the planner while "checking one-off
  // rides…" is showing clears RJ.start — which used to silently drop this CTA for
  // ~4 of every 5 no-route results (EXP-171 exposure shortfall, 43 of 230).
  // IDEAS #1334 (routing-gang phase B): when no logged ride connects A and B, draw the plain road route dashed
  // with the known spots along it. Sticky 50/50 arm route-none-road-v1; both arms are counted. No sentences:
  // the dashed line and spot dots speak for themselves. ok=0 means OSRM/geometry/spots failed.
  async function showNoRouteRoad(from, to) {
    try {
      const arm = hmVariant("route-none-road-v1", ["ctrl", "road"]);
      hmTrack("route_none_road_exposure", { arm: arm });
      if (arm !== "road") return;
      const tok = RJ._token;   // clearRoutes() replaces it, so a newer search / cleared map invalidates this one
      const coords = [from, to].map((p) => `${p[1]},${p[0]}`).join(";");
      let line = null;
      try {
        const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`);
        const d = await r.json();
        if (d.code === "Ok" && d.routes && d.routes[0]) line = d.routes[0].geometry.coordinates.map((c) => [c[1], c[0]]);
      } catch (e) { /* ok=0 below */ }
      if (RJ._token !== tok) return;
      if (!line || line.length < 2) { hmTrack("route_none_road_shown", { arm: arm, ok: 0, n_spots: 0 }); return; }
      const C = window.RGChain;
      const cum = [0];
      for (let k = 1; k < line.length; k++) cum.push(cum[k - 1] + haversineKm(line[k - 1], line[k]));
      let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
      line.forEach((q) => { la0 = Math.min(la0, q[0]); la1 = Math.max(la1, q[0]); lo0 = Math.min(lo0, q[1]); lo1 = Math.max(lo1, q[1]); });
      const m = 0.05, spots = [];
      for (const mk of (window.allMarkers || [])) {
        const dd = mk.options && mk.options._data;
        if (dd && dd.lat >= la0 - m && dd.lat <= la1 + m && dd.lon >= lo0 - m && dd.lon <= lo1 + m) spots.push(dd);
      }
      const step = Math.max(1, Math.round(line.length / 300));
      const sl = [], sc = [];
      line.forEach((q, k) => { if (k % step === 0 || k === line.length - 1) { sl.push(q); sc.push(cum[k]); } });
      let rows = [];
      if (C && C.nearRoute && C.driverList) rows = C.driverList(C.nearRoute(spots, sl, sc, 3), Date.now(), 2).slice(0, 8);
      RJ.routeLayer = RJ.routeLayer || L.layerGroup().addTo(map);
      RJ.spotLayer = RJ.spotLayer || L.layerGroup().addTo(map);
      L.polyline(line, { color: "#5f6368", weight: 4, opacity: 0.85, dashArray: "8 8" }).addTo(RJ.routeLayer);
      rows.forEach((r) => {
        L.circleMarker([r.s.lat, r.s.lon], { radius: 6, color: "#fff", weight: 1.5, fillColor: "#188038", fillOpacity: 0.95 })
          .on("click", (e) => {
            hmTrack("route_none_road_spot_click", { arm: arm });
            openSpotSheet([r.s.lat, r.s.lon], e.originalEvent);
          })
          .addTo(RJ.spotLayer);
      });
      try { map.fitBounds(L.latLngBounds(line), { padding: [30, 30] }); } catch (e) { /* cosmetic */ }
      hmTrack("route_none_road_shown", { arm: arm, ok: 1, n_spots: rows.length, km: Math.round(cum[cum.length - 1]) });
    } catch (e) { /* must never break routing */ }
  }

  // IDEAS #1400: no route and an end is outside our coverage -> link that country's Hitchwiki page (human-written
  // advice, no new prose by us; label is the country name + "(Hitchwiki)" like the wiki-exit row). Sticky arm
  // no-route-country-v1 keeps a control; events carry the arm. Country = point-in-polygon on /static/countries.geojson.
  const NR_COUNTRY_ALIASES = { "United States of America": "United States", "People's Republic of China": "China",
    "Republic of Serbia": "Serbia", "United Republic of Tanzania": "Tanzania", Czechia: "Czech Republic" };
  function ptInRing(lat, lon, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function countryNameAt(geo, pt) {
    for (const f of geo.features || []) {
      const g = f.geometry; if (!g) continue;
      const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
      for (const poly of polys) {
        if (ptInRing(pt[0], pt[1], poly[0]) && !poly.slice(1).some((h) => ptInRing(pt[0], pt[1], h))) return f.properties && f.properties.name;
      }
    }
    return null;
  }
  function showNoRouteCountry(reason, from, to) {
    try {
      const pt = reason === "dest-uncovered" ? to : reason === "start-uncovered" ? from : reason === "both-uncovered" ? to : null;
      if (!pt || !panel) return;
      const arm = hmVariant("no-route-country-v1", ["off", "on"]);
      hmTrack("route_none_country_exposure", { arm: arm });
      if (arm !== "on") return;
      fetch("/static/countries.geojson").then((r) => r.json()).then((geo) => {
        const name = countryNameAt(geo, pt);
        if (!name) return;
        const sheet = resultsSheet() || panel;
        if (sheet.querySelector(".rp-nr-country")) return;
        const row = document.createElement("div");
        row.className = "rp-nr-country";
        row.style.cssText = "margin:8px 12px;font-size:14px";
        const a = document.createElement("a");
        a.href = "https://hitchwiki.org/en/" + encodeURI((NR_COUNTRY_ALIASES[name] || name).replace(/ /g, "_"));
        a.target = "_blank"; a.rel = "noopener"; a.textContent = NR_COUNTRY_ALIASES[name] || name;
        row.appendChild(a);
        row.appendChild(document.createTextNode(" (Hitchwiki)"));
        a.addEventListener("click", () => hmTrack("route_none_country_clicked", { arm: "on" }));
        const cta = panel.querySelector(".rp-no-route-cta");
        (cta || sheet).insertAdjacentElement(cta ? "afterend" : "beforeend", row);
        hmTrack("route_none_country_shown", { arm: "on" });
      }).catch(() => {});
    } catch (e) { /* must never break routing */ }
  }

  function showNoRouteStartAction(origin) {
    const cta = panel && panel.querySelector(".rp-no-route-cta");
    if (!cta || !origin) return;
    // Shipped to 100% (IDEAS #532): in the 28 d to 2026-09-20 the arm had 9 taps on 80 exposures
    // and no harm signal; the button only adds a way forward. Event names unchanged.
    hmTrack("route_none_start_exposure_cta");
    cta.hidden = false;
    cta.onclick = function () {
      if (!window.inride || !window.inride.journeyFlow) return;
      hmTrack("route_none_start_clicked_cta");
      const start = origin;
      close();
      window.inride.journeyFlow.startFromChoose(
        { lat: start[0], lon: start[1] },
        "route-results",
      );
    };
  }

  // #497: an uncovered end is a place nobody has logged a ride, and the person
  // searching it is exactly who might know one. Offer the normal add-a-spot flow
  // there. No text is written for them; the map only points at the gap. Additive
  // to the start CTA above (own events, no variant split). Only the end that lacks
  // coverage is offered (destination first when both do); a "gap in the middle"
  // has no single place to point at, so it gets nothing.
  function showNoRouteAddSpotAction(reason, from, to) {
    const btn = panel && panel.querySelector(".rp-no-route-add");
    if (!btn || reason === "gap-in-middle") return;
    const end = reason === "start-uncovered" ? "start" : "dest";
    const at = end === "start" ? from : to;
    hmTrack("route_none_add_spot_shown", { end: end });
    btn.hidden = false;
    btn.onclick = function () {
      if (typeof window.startAddSpotFromGesture !== "function") return;
      hmTrack("route_none_add_spot_clicked", { end: end });
      const latlng = L.latLng(at[0], at[1]);
      close();
      map.setView([at[0], at[1]], Math.max(map.getZoom(), 13));
      // A pick already in progress would swallow this as "move the pin" (see
      // startAddSpotFromGesture), so end it first.
      if (typeof cleanupLocationSelection === "function") cleanupLocationSelection();
      window.startAddSpotFromGesture(latlng, null);
    };
  }

  // The graph spot closest to pt within maxKm, as [index, km], or null.
  // Linear over the spot list: it runs once per failed search, never per frame.
  function nearestSpot(R, pt, maxKm) {
    let best = null;
    for (let i = 0; i < R.spots.length; i++) {
      const km = haversineKm(pt, R.spots[i]);
      if (km <= maxKm && (!best || km < best[1])) best = [i, km];
    }
    return best;
  }

  // #649: an uncovered end is by definition farther than DEFAULT_MAX_WALK from any
  // logged spot, and the prose asks the person to move it by hand, which almost
  // nobody does. When exactly one end is uncovered, silently retry from the nearest
  // covered spot and, only if that connects, offer the result behind one tap. The
  // label carries a number and nothing else; the route it shows is the logged one.
  const SNAP_MAX_KM = 150;
  // #1708: where to retry a snapped search, best first, as [[lat, lon], km, src] triples.
  // dest end: the failed search already explored everything reachable from the start, and
  // R.lastGap (#1669) is the reached spot nearest the destination, so it connects by
  // construction ("gap"). Replay of 45 real dest-uncovered searches: 16 snap vs 8 with the
  // nearest spot alone. start end: every logged ride edge is boardable (buildRouter), so one
  // backward search from the destination's spots gives every spot that can reach it, and the
  // nearest of those to the start connects ("rev"). The plain nearest spot ("nearest") is the
  // fallback for both, since it is often an island.
  function reverseReach(R, dest, maxWalk) {
    if (!R.revAdj) {
      const rv = new Map();
      R.edgeKm.forEach((_km, key) => { const u = Math.floor(key / 1e7), v = key - u * 1e7;
        if (!rv.has(v)) rv.set(v, []); rv.get(v).push(u); });
      R.revAdj = rv;
    }
    const seen = new Set(), q = [];
    spotsNear(R, dest, maxWalk).forEach(([i]) => { if (!seen.has(i)) { seen.add(i); q.push(i); } });
    for (let h = 0; h < q.length; h++) {
      const v = q[h];
      (R.revAdj.get(v) || []).forEach((u) => { if (!seen.has(u)) { seen.add(u); q.push(u); } });
      (R.walkAdj.get(v) || []).forEach(([u]) => { if (!seen.has(u)) { seen.add(u); q.push(u); } });
    }
    return seen;
  }
  function snapCandidates(R, end, from, to, maxKm) {
    const out = [];
    const g = R.lastGap;
    if (end === "dest" && g && g.km <= maxKm) out.push([[g.lat, g.lon], g.km, "gap"]);
    if (end === "start") {
      let best = null;
      reverseReach(R, to, DEFAULT_MAX_WALK).forEach((i) => { const km = haversineKm(from, R.spots[i]);
        if (km <= maxKm && (!best || km < best[1])) best = [i, km]; });
      if (best) out.push([R.spots[best[0]], best[1], "rev"]);
    }
    const near = nearestSpot(R, end === "start" ? from : to, maxKm);
    if (near && !(out.length && out[0][0][0] === R.spots[near[0]][0] && out[0][0][1] === R.spots[near[0]][1])) {
      out.push([R.spots[near[0]], near[1], "nearest"]);
    }
    return out;
  }
  function showNoRouteSnapAction(R, reason, from, to) {
    const btn = panel && panel.querySelector(".rp-no-route-snap");
    if (!btn || (reason !== "start-uncovered" && reason !== "dest-uncovered")) return;
    const end = reason === "start-uncovered" ? "start" : "dest";
    // alternatives() resets R.lastGap, so read the candidates first.
    const cands = snapCandidates(R, end, from, to, SNAP_MAX_KM);
    let alt = [], km = 0, src = "";
    for (let i = 0; i < cands.length && !alt.length; i++) {
      const spot = cands[i][0];
      alt = end === "start"
        ? alternatives(R, spot, to, DEFAULT_MAX_WALK, 3, 0.6)
        : alternatives(R, from, spot, DEFAULT_MAX_WALK, 3, 0.6);
      if (alt.length) { km = Math.round(cands[i][1]); src = cands[i][2]; }
    }
    if (!alt.length) return;
    hmTrack("route_none_snap_shown", { end: end, km: km, src: src });
    btn.textContent = T("Nearest logged route starts {km} km away — show it", { km: km });
    btn.hidden = false;
    btn.onclick = function () {
      hmTrack("route_none_snap_clicked", { end: end, km: km, src: src });
      clearRoutes();
      hmTrack("route_found", { graph: "snapped", options: alt.length });
      showRoutes(alt);
    };
  }

  // When no route is found, explain which end is the problem so the user can act
  // (move a point, or search only the part of the trip that has coverage). An
  // endpoint is "covered" if any repeatable-route spot sits within walking range;
  // if both are covered but still unconnected, the middle lacks logged rides.
  function diagnoseNoRoute(R, start, dest, maxWalk, triedOneOff) {
    const startCovered = spotsNear(R, start, maxWalk).length > 0;
    const destCovered = spotsNear(R, dest, maxWalk).length > 0;
    if (!startCovered && !destCovered) {
      return T("No route found: both your start and destination are in areas where too few people have hitchhiked. Try points nearer to major roads or cities.");
    }
    if (!startCovered) {
      return T("No route found: your starting point is in an area where too few people have hitchhiked. Move it closer to a major road or city, or search just the later part of your trip.");
    }
    if (!destCovered) {
      return T("No route found: your destination is in an area where too few people have hitchhiked. Move it closer to a major road or city, or search just the earlier part of your trip.");
    }
    // The middle is the gap. Say so — and, when the one-off graph was searched
    // too, that no single logged ride bridges it either.
    return T(triedOneOff
      ? "No route found: we couldn't connect these two points, even using rides only one person has logged. Try searching for part of the route — e.g. between larger cities along the way."
      : "No route found: we couldn't connect these two points with repeatable rides. Try searching for part of the route — e.g. between larger cities along the way.");
  }

  // ---- shareable route URL (/dir/<slat>,<slon>/<dlat>,<dlon>) ------------
  // Google-Maps-style: the current start+destination live in the URL so the link
  // reopens the same route. The endpoints sit in the path, not a #dir/ fragment,
  // for the same reason spot ids do (see map.js): messengers strip the fragment
  // when auto-linking a pasted URL — and a fragment never reaches the server, so
  // a hash link could never carry the OpenGraph preview Flask renders for /dir/.
  // replaceState (not assignment) avoids firing a navigate/popstate loop; a fresh
  // load / paste is handled in init().
  const DIR_PATH_RE = /^\/dir\/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\/?$/;

  // The map is also served under /<lang> for every non-English language, so the
  // route path arrives as /de/dir/… there. map.js owns that translation (appPath /
  // langPath are top-level bindings in it, like BASE_PATH above); these wrappers
  // degrade to the raw path if routing.js is ever loaded without it.
  const routePath = (p) => (typeof appPath === "function" ? appPath(p) : p);
  const localisedPath = (p) => (typeof langPath === "function" ? langPath(p) : p);

  // Beacon the requested route to the server so we can see which corridors are in
  // demand — routing is computed client-side, so this is the only server signal.
  // sendBeacon is fire-and-forget and survives the page being navigated away.
  function logRouteRequest(from, to) {
    try {
      const body = JSON.stringify({
        slat: +from[0].toFixed(5), slon: +from[1].toFixed(5),
        dlat: +to[0].toFixed(5), dlon: +to[1].toFixed(5),
        // The geocoded/reverse-geocoded labels of each endpoint, if known.
        sname: (RJ.start && RJ.start.label) || "",
        dname: (RJ.dest && RJ.dest.label) || "",
      });
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon) navigator.sendBeacon("/log-route-request", blob);
    } catch (e) { /* logging must never break routing */ }
  }

  // Server-side copy of the found/none outcome (no coordinates), so the planner's headline
  // rate is still measurable when the analytics service is down.
  function logRouteOutcome(outcome, graph, options, reason) {
    try {
      const body = JSON.stringify({
        outcome: outcome, graph: graph || "", options: options || 0, reason: reason || "",
        auto: (navigator.webdriver === true || /HeadlessChrome/.test(navigator.userAgent)) ? 1 : 0,
      });
      if (navigator.sendBeacon) navigator.sendBeacon("/log-route-outcome", new Blob([body], { type: "application/json" }));
    } catch (e) { /* logging must never break routing */ }
  }

  function updateShareUrl() {
    if (!RJ.start || !RJ.dest) return;
    const f = RJ.start.latlng, t = RJ.dest.latlng;
    const path = `/dir/${f[0].toFixed(5)},${f[1].toFixed(5)}/${t[0].toFixed(5)},${t[1].toFixed(5)}`;
    // A legacy #dir hash described this very route; drop it rather than carry a
    // second, staler copy of the state. A #map= viewport is kept.
    const hash = location.hash.slice(1).startsWith("dir/") ? "" : location.hash;
    // Keep the visitor's language in the address bar: /dir/ is noindex in every
    // language, so nothing is lost by not canonicalising it to the English path,
    // and a reload of the shared link must not switch the UI language.
    history.replaceState(null, "", localisedPath(path) + location.search + hash);
    try {
      localStorage.setItem(LAST_ROUTE_KEY, JSON.stringify({ from: f, to: t, ts: Date.now() }));
    } catch (e) { /* storage unavailable: the resume chip is a nice-to-have */ }
  }
  // Rounded stop coordinates of the planned route, kept on the same device so a later journey can be
  // tagged "started near a planned stop" (plan-to-road link, EXP-1331). Never sent anywhere; inride.js
  // reduces it to a distance bucket.
  function saveRouteSpots(list) {
    try {
      const rec = JSON.parse(localStorage.getItem(LAST_ROUTE_KEY) || "null");
      if (!rec) return;
      rec.spots = list.slice(0, 20).map((x) => [Math.round(x.lat * 1000) / 1000, Math.round(x.lon * 1000) / 1000]);
      localStorage.setItem(LAST_ROUTE_KEY, JSON.stringify(rec));
    } catch (e) { /* optional */ }
  }
  // Same-device memory of the last planned route, for the "continue your last
  // route" chip (EXP-820): anonymous, no server write, no cross-session id.
  const LAST_ROUTE_KEY = "hmLastRoute";
  function readLastRoute() {
    let rec;
    try { rec = JSON.parse(localStorage.getItem(LAST_ROUTE_KEY) || "null"); } catch (e) { return null; }
    if (!rec || !Array.isArray(rec.from) || !Array.isArray(rec.to) || !isFinite(rec.ts)) return null;
    if (rec.from.concat(rec.to).some((n) => !isFinite(n))) return null;
    const ageDays = (Date.now() - rec.ts) / 86400000;
    return ageDays >= 1 && ageDays <= 14 ? rec : null;
  }
  function maybeShowResumeChip() {
    // The map always writes #map=z/lat/lon (map.js updateMapHash); only other hashes (#menu, #routing...) mean the visitor is mid-task.
    if (routeFromUrl() || (location.hash && !/^#map=/.test(location.hash)) || RJ.active) return;
    let path = routePath(location.pathname || "");
    if (path !== "/" && path !== "") return;
    const rec = readLastRoute();
    if (!rec) return;
    const arm = hmVariant("route-resume-v1", ["control", "chip"]);
    if (arm !== "chip") return;
    const chip = document.createElement("button");
    chip.type = "button"; chip.className = "rp-resume-chip";
    chip.textContent = T("Continue your last route");
    chip.addEventListener("click", function () {
      hmTrack("route_resume_clicked", { variant: arm });
      chip.remove();
      openBetween(rec.from, rec.to);
    });
    document.body.appendChild(chip);
    hmTrack("route_resume_shown", { variant: arm });
    // #1332: did the planned trip happen? One tap, once per plan, labels only.
    let answered = false;
    try { answered = localStorage.getItem("hmWentAns") === String(rec.ts); } catch (e) {}
    if (!answered) {
      const row = document.createElement("div");
      row.className = "rp-went-row";
      [["yes", "I went"], ["no", "Not yet"]].forEach(function (x) {
        const b = document.createElement("button");
        b.type = "button"; b.textContent = x[1];
        b.addEventListener("click", function () {
          hmTrack("route_went", { ans: x[0], age_d: Math.round((Date.now() - rec.ts) / 86400000) });
          try { localStorage.setItem("hmWentAns", String(rec.ts)); } catch (e) {}
          row.remove();
        });
        row.appendChild(b);
      });
      document.body.appendChild(row);
    }
  }
  function parseDirPath(pathname) {
    const m = DIR_PATH_RE.exec(routePath(pathname || ""));
    if (!m) return null;
    return { from: [+m[1], +m[2]], to: [+m[3], +m[4]] };
  }
  function parseShareUrl(hash) {
    // Legacy "#dir/<slat>,<slon>/<dlat>,<dlon>" -> {from:[lat,lon], to:[lat,lon]} or null
    const parts = hash.replace(/^#/, "").split("/");
    if (parts[0] !== "dir" || parts.length < 3) return null;
    const a = parts[1].split(",").map(Number), b = parts[2].split(",").map(Number);
    if (a.length !== 2 || b.length !== 2 || a.concat(b).some((n) => !isFinite(n))) return null;
    return { from: a, to: b };
  }
  function routeFromUrl() {
    return parseDirPath(location.pathname) || parseShareUrl(location.hash);
  }
  function openFromUrl() {
    const p = routeFromUrl();
    if (!p) return false;
    open();
    // setPoint fills the input and auto-computes once both ends are set.
    setPoint("start", p.from, coordLabel(p.from));
    setPoint("dest", p.to, coordLabel(p.to));
    // Reverse-geocode nicer labels in the background.
    reverseLabel("start", p.from); reverseLabel("dest", p.to);
    return true;
  }
  // Plan a route between two known points (the spot pane's "Route" button on a ride's
  // destination). Same steps as a shared /dir/ link, minus the URL round-trip.
  function openBetween(from, to) {
    open();
    setPoint("start", from, coordLabel(from));
    setPoint("dest", to, coordLabel(to));
    reverseLabel("start", from); reverseLabel("dest", to);
  }
  // IDEAS #1405: planner opened from a place search; the place is the destination, the start
  // stays empty (focus moves to it) so we never prompt for location.
  function openTo(to, label) {
    open();
    if (!RJ.dest) setPoint("dest", to, label || coordLabel(to));
    if (!RJ.start) setTimeout(() => fieldInput("start") && fieldInput("start").focus(), 60);
  }
  // Till 2026-11-23: planner opened from a spot (map.js spot-cluster nudge). The spot is the start and focus moves
  // to the destination; start_src "spot_nudge" on route_searched tells these searches apart.
  function openFrom(from, label) {
    open();
    RJ._nextSrc = "spot_nudge";
    setPoint("start", from, label || coordLabel(from));
    if (!label) reverseLabel("start", from);
    setTimeout(() => fieldInput("dest") && fieldInput("dest").focus(), 60);
  }
  function coordLabel(ll) { return ll[0].toFixed(4) + ", " + ll[1].toFixed(4); }
  function reverseLabel(field, ll) {
    if (!photon || !photon.reverse) return;
    photon.reverse(L.latLng(ll[0], ll[1]), map.getZoom(), (results) => {
      if (results && results[0] && RJ[field]) {
        RJ[field].label = (results[0].name || "").split(",").slice(0, 2).join(",") || RJ[field].label;
        if (fieldInput(field)) fieldInput(field).value = RJ[field].label;
      }
    });
  }

  // Routes must not live in the default overlay pane: style.css dims it to 30%
  // opacity while zoomed out (body.zoomed-out, set below zoom 9). That rule
  // exists to keep a spot's destination arrows from cluttering a wide view — but
  // drawRoutes() fitBounds()es onto a whole intercity route, which lands below
  // zoom 9 every time, so the routes would draw at 30% opacity. Own pane, above
  // the overlay pane (400), the country choropleth (450) and the destination
  // arrow heads (455), below the markers (600).
  function routePane() {
    if (!map.getPane("routes")) {
      const p = map.createPane("routes");
      p.style.zIndex = 460;
    }
    // With preferCanvas, Leaflet keeps this pane's renderer canvas — sized to the
    // whole map — in the DOM after clearRoutes() removes the polylines. An empty
    // canvas above the choropleth would swallow every country click, so the pane
    // only accepts pointer events while routes are actually drawn.
    map.getPane("routes").style.pointerEvents = "";
    return "routes";
  }

  // Let clicks fall through to the layers underneath (choropleth, spot markers)
  // once no route is drawn. See routePane().
  function disableRoutePanePointerEvents() {
    const p = map.getPane("routes");
    if (p) p.style.pointerEvents = "none";
  }

  function drawRoutes() {
    // Defensive: never stack layers if one already exists.
    [RJ.routeLayer, RJ.spotLayer, RJ.tagLayer].forEach((l) => { if (l) map.removeLayer(l); });
    RJ.routeLayer = L.layerGroup().addTo(map);
    RJ.tagLayer = L.layerGroup().addTo(map);
    RJ.spotLayer = L.layerGroup().addTo(map);
    // Draw slowest first so the fastest ends up on top.
    RJ.routes.forEach((rt) => { rt._layers = []; });
    for (let i = RJ.routes.length - 1; i >= 0; i--) drawOneRoute(i);
    // Fit to the fastest route.
    const pts = [].concat(...RJ.routes[0].legs.map((l) => l.path));
    map.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [30, 140], paddingBottomRight: [30, 40] });
  }

  function drawOneRoute(i) {
    const rt = RJ.routes[i], color = ALT_COLORS[i % ALT_COLORS.length];
    rt._layers = [];
    rt.legs.forEach((leg) => {
      const pl = L.polyline(leg.path, {
        color, opacity: 0.35, weight: leg.mode === "walk" ? 3 : 5,
        dashArray: leg.mode === "walk" ? "2 8" : null, lineCap: "round", lineJoin: "round",
        pane: routePane(),
      });
      pl.options._car = leg.mode === "car";
      // Stop the click here: with preferCanvas a polyline click otherwise also
      // fires the map click, which would drop a new point and recompute.
      pl.on("click", (e) => { RJ._pickAt = Date.now(); L.DomEvent.stopPropagation(e); highlight(i); });
      pl.addTo(RJ.routeLayer); rt._layers.push(pl);
    });
  }

  function tagIcon(rt, i) {
    const color = ALT_COLORS[i % ALT_COLORS.length];
    const e = routeEnds(rt);
    const mid = e.midWalkMin > 0.5 ? ` · ${T("{time} walk", { time: fmtTime(e.midWalkMin) })}` : "";
    const ends = endsLabel(rt);
    return L.divIcon({
      className: "route-tag-wrap",
      html: `<div class="route-tag active" style="--rc:${color}">
        <b>${fmtTime(e.coreMin)}</b><span class="rt-sub">${fmtDist(rt.carKm)}${mid}</span>
        ${ends ? `<span class="rt-ends">${ends}</span>` : ""}</div>`,
      iconSize: null, iconAnchor: [0, 12],
    });
  }

  // #1366 (routing-gang phase B): which option people commit to, not just which they click.
  // Index/count + the same 0.5-degree cells as route_judged; no exact coordinates.
  function trackCommit(via, i) {
    try {
      const cell = (ll) => (Math.round(ll[0] * 2) / 2) + "," + (Math.round(ll[1] * 2) / 2);
      hmTrack("route_committed", { via: via, idx: i, of: RJ.routes.length, a_cell: cell(RJ.start.latlng), b_cell: cell(RJ.dest.latlng) });
    } catch (e) { /* analytics must never break routing */ }
  }

  function highlight(i) {
    RJ.highlight = i;
    RJ.routes.forEach((rt, j) => {
      const on = j === i;
      // Non-selected routes stay as faint real roads; the selected one is solid.
      rt._layers.forEach((pl) => pl.setStyle({
        opacity: on ? 0.95 : 0.22,
        weight: pl.options._car ? (on ? 6 : 4) : (on ? 4 : 3),
      }));
      if (on) rt._layers.forEach((pl) => pl.bringToFront());
    });
    // A single time tag, only on the selected route.
    if (RJ.tagMarker) { RJ.tagLayer.removeLayer(RJ.tagMarker); RJ.tagMarker = null; }
    const rt = RJ.routes[i];
    const all = [].concat(...rt.legs.map((l) => l.path));
    const tp = all[Math.floor(all.length * 0.45)];
    RJ.tagMarker = L.marker(tp, { icon: tagIcon(rt, i), interactive: true, zIndexOffset: 600 });
    RJ.tagMarker.on("click", (e) => { RJ._pickAt = Date.now(); L.DomEvent.stopPropagation(e); });
    RJ.tagMarker.addTo(RJ.tagLayer);
    // Only the highlighted route's spots are shown.
    drawRouteSpots(i);
    drawStopHints(i);
    const sheet = resultsSheet();
    if (sheet) sheet.querySelectorAll(".rp-option").forEach((r) => r.classList.toggle("active", Number(r.dataset.i) === i));
  }

  // Fuel / rest / service stops along the highlighted route, read from the static OSM stop tiles (no Overpass call).
  // Shown as small orange dots: "if your driver turns off early, ask to be let out here". Display only, from OSM,
  // not checked for hitchhiking. Max one per 15 km, none within 3 km of the route ends. EXP-1313.
  async function drawStopHints(i) {
    const F = window.RGFallback;
    RJ._stopSeq = (RJ._stopSeq || 0) + 1;
    const seq = RJ._stopSeq;
    if (RJ.stopLayer) RJ.stopLayer.clearLayers();
    if (!F) return;
    const rt = RJ.routes[i];
    // Use the drawn lines: once the OSRM street geometry has replaced the spot-to-spot segments they follow the real road.
    const line = [].concat(...rt.legs.map((l, li) => (l.mode === "car" && rt._layers[li]
      ? rt._layers[li].getLatLngs().map((q) => [q.lat, q.lng]) : [])));
    if (line.length < 2) return;
    const cum = [0];
    for (let k = 1; k < line.length; k++) cum.push(cum[k - 1] + haversineKm(line[k - 1], line[k]));
    const total = cum[cum.length - 1];
    if (total < 20 || total > 1500) return;
    const step = Math.max(1, Math.round(line.length / 300));
    const idxs = line.map((_, k) => k).filter((k) => k % step === 0 || k === line.length - 1);
    const pts = idxs.map((k) => line[k]);
    if (!F.inCoverage(pts)) return;
    let els;
    try {
      const tiles = await Promise.all(F.tileKeys(pts, 0.01).map((k) => fetch(`/static/osm-stops/${k}.json`)
        .then((r) => (r.status === 404 ? [] : r.ok ? r.json() : Promise.reject(new Error(r.status))))));
      els = F.tileElements(tiles, pts, 0.01);
    } catch (e) { return; }
    if (seq !== RJ._stopSeq || RJ.highlight !== i) return; // user picked another route meanwhile
    const found = [];
    let entry = null;
    for (const e of els) {
      const tg = e.tags || {};
      let off = 1e9, at = 0;
      for (let k = 0; k < pts.length; k++) {
        const d = haversineKm([e.lat, e.lon], pts[k]);
        if (d < off) { off = d; at = cum[idxs[k]]; }
      }
      // "Highway access toward B": first motorway exit or service area on the road line out of A (Till 2026-10-19; #1308,
      // same rule as the dev page: within 0.4 km of the line and 40 km of the start).
      const isJ = tg.highway === "motorway_junction", isSvc = tg.highway === "services" || tg.highway === "rest_area";
      if ((isJ || isSvc) && off <= 0.4 && at <= 40 && (!entry || at < entry.at)) {
        entry = { lat: e.lat, lon: e.lon, at, name: tg.name || (isJ ? (tg.ref ? "Exit " + tg.ref : "Motorway exit") : "Service / rest area") };
      }
      if (isJ) continue;
      if (off > 0.5 || at < 3 || at > total - 3) continue;
      found.push({ lat: e.lat, lon: e.lon, at, svc: tg.highway === "services" || tg.highway === "rest_area",
        name: tg.name || (tg.amenity === "fuel" ? "Fuel station" : "Service / rest area") });
    }
    found.sort((x, y) => (y.svc - x.svc) || x.at - y.at);
    const keep = [];
    for (const f of found) if (!keep.some((k) => Math.abs(k.at - f.at) < 15)) keep.push(f);
    if (!RJ.stopLayer) RJ.stopLayer = L.layerGroup().addTo(map);
    saveRouteSpots((entry ? [entry] : []).concat(keep));
    if (entry) {
      // 50/50 split so the effect on found routes can be read (route-entry-v1); the control arm is counted but sees nothing.
      const arm = hmVariant("route-entry-v1", ["control", "entry"]);
      const eKey = i + ":" + JSON.stringify([RJ.start, RJ.dest]);
      if (RJ._entryShown !== eKey) { RJ._entryShown = eKey; hmTrack("route_entry_shown", { variant: arm }); }
      if (arm === "entry") {
        const esc0 = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
        L.circleMarker([entry.lat, entry.lon], { radius: 7, color: "#1a73e8", weight: 3, fillColor: "#fff", fillOpacity: 1 })
          .bindPopup(`<b>${T("Highway access toward B")}</b><br>` + T("{name}, km {km} along the road", { name: esc0(entry.name), km: Math.round(entry.at) }) + `<br>`
            + `<small>${T("First exit or service area on the road out of A.")} ${T("From OpenStreetMap, not checked for hitchhiking.")}</small>`)
          .on("popupopen", () => hmTrack("route_entry_click", {}))
          .addTo(RJ.stopLayer);
      }
    }
    if (!keep.length) return;
    keep.forEach((x) => {
      const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
      L.circleMarker([x.lat, x.lon], { radius: 5, color: "#e37400", weight: 2, fillColor: "#fbbc04", fillOpacity: 0.9 })
        .bindPopup(`<b>\u26FD ${esc(x.name)}</b><br>` + T("km {km} on this route. If your driver turns off before the next stop, ask to be let out here: riders let out at fuel and rest stops got a next ride about 1.6x as often.", { km: Math.round(x.at) })
          + `<br><small>${T("From OpenStreetMap, not checked for hitchhiking.")}</small>`)
        .on("popupopen", () => hmTrack("route_dropoff_click", { svc: x.svc, at: Math.round(x.at) }))
        .addTo(RJ.stopLayer);
    });
    const shownKey = i + ":" + keep.length + ":" + Math.round(total);
    if (RJ._stopShown !== shownKey) { RJ._stopShown = shownKey; hmTrack("route_dropoff_shown", { n: keep.length }); }
  }

  // Marker for a spot where you get in or out of a car. The first boarding spot
  // and the final drop-off get their own symbols (thumb / finish flag) so the
  // two ends of the hitchhiking part of the route read at a glance; every other
  // boarding spot is an intermediate car change.
  function carStopIcon(kind, color) {
    const glyph = kind === "first" ? "fa-solid fa-thumbs-up"
      : kind === "last" ? "fa-solid fa-flag-checkered" : "fa-solid fa-right-left";
    return L.divIcon({ className: "route-change-spot route-stop-" + kind,
      html: `<div style="--rc:${color}"><i class="${glyph}"></i></div>`,
      iconSize: [22, 22], iconAnchor: [11, 11] });
  }

  // Only the highlighted route's spots are shown: every spot along it, with the
  // change points (where you board a new car) highlighted. Clicking any spot
  // opens the normal spot bottom sheet (all rides at that spot).
  function drawRouteSpots(i) {
    if (RJ.spotLayer) RJ.spotLayer.clearLayers();
    const rt = RJ.routes[i], color = ALT_COLORS[i % ALT_COLORS.length];
    const seen = new Set();
    const carLegs = rt.legs.filter((l) => l.mode === "car");
    const firstLeg = carLegs[0], lastLeg = carLegs[carLegs.length - 1];
    rt.legs.forEach((leg) => {
      if (leg.mode !== "car") return;
      leg.path.forEach((c, idx) => {
        const key = c[0].toFixed(5) + "_" + c[1].toFixed(5);
        // First spot of the first car leg = where you board the first car;
        // last spot of the last car leg = where you get off for good.
        const kind = leg === firstLeg && idx === 0 ? "first"
          : leg === lastLeg && idx === leg.path.length - 1 ? "last"
            : idx === 0 ? "change" : null;
        const change = kind !== null; // boarding / final drop-off spot
        if (seen.has(key) && !change) return; seen.add(key);
        let m;
        if (change) {
          const tip = kind === "first" ? T("Start hitchhiking here — tap for rides")
            : kind === "last" ? T("Get off here — tap for rides") : T("Change car here — tap for rides");
          m = L.marker(c, { icon: carStopIcon(kind, color), zIndexOffset: 400 })
            .bindTooltip(tip, { direction: "top" });
        } else {
          // Same pane as the route lines — a circleMarker is a Path, so it would
          // otherwise be dimmed with the default overlay pane (see routePane).
          m = L.circleMarker(c, { radius: 4.5, color: "#fff", weight: 1, fillColor: color, fillOpacity: 0.95,
            pane: routePane() });
        }
        m.on("click", (e) => { RJ._pickAt = Date.now(); L.DomEvent.stopPropagation(e); openSpotSheet(c, e); });
        m.addTo(RJ.spotLayer);
      });
    });
  }

  // Open the normal spot bottom sheet for the real map spot nearest a route spot
  // (that marker already carries the right spotId + rides), reusing map.js.
  function openSpotSheet(latlng, e) {
    const markers = window.allMarkers;
    if (!markers || !markers.length || typeof handleMarkerClick !== "function") return false;
    const target = L.latLng(latlng[0], latlng[1]);
    let best = null, bestD = Infinity;
    for (const mk of markers) {
      const d = mk.getLatLng().distanceTo(target);
      if (d < bestD) { bestD = d; best = mk; }
    }
    if (!best || bestD >= 150) return false;
    handleMarkerClick(best, best.getLatLng(), e);
    return true;
  }

  // Itinerary spot links: open the spot sheet in place when the marker is on the
  // map, otherwise let the browser follow the permalink (markers are filtered out
  // by the active filters, or not loaded yet).
  function spotLink(c) {
    const a = document.createElement("a");
    a.href = spotHref(c);
    a.className = "rp-spot-link";
    a.textContent = coordLabel(c);
    a.addEventListener("click", (e) => {
      hmTrack("route_spot_link_clicked", {});
      if (openSpotSheet(c, e)) e.preventDefault();
    });
    return a;
  }

  // ---- street-following geometry (OSRM) for ALL routes -------------------
  async function upgradeAllToStreets(token) {
    // Snap the highlighted route first, then the rest, so the focused route
    // gets real roads soonest. Sequential to stay gentle on the OSRM demo server.
    const order = RJ.routes.map((_, i) => i).sort((a, b) => (a === RJ.highlight ? -1 : b === RJ.highlight ? 1 : 0));
    for (const i of order) {
      const rt = RJ.routes[i];
      for (let li = 0; li < rt.legs.length; li++) {
        const leg = rt.legs[li];
        if (leg.mode !== "car" || leg.path.length < 2) continue;
        const pl = rt._layers[li];
        const geo = await streetGeometry(leg.path, leg.km);
        if (token !== RJ._token) return;      // a newer compute superseded us
        if (geo && map.hasLayer(pl)) { pl.setLatLngs(geo); if (i === RJ.highlight) drawStopHints(i); }
      }
    }
  }

  // A car leg is a single ride: you board at leg.path[0] and get out at the last
  // anchor. Everything between is a corridor spot the driver merely passed, and
  // those sit at petrol stations, rest areas and on-ramps rather than on the
  // carriageway. Passed to OSRM as via points they become hard constraints, so
  // the line left the motorway and looped back at every one of them — two
  // anchors 2.6 km apart on the AP-7 cost 13 km of phantom driving. The rider
  // only has to be at the two ends, so only those are sent; the corridor
  // anchors keep their own markers (drawRouteSpots) and no longer bend the line.
  const BEARING_RANGE_DEG = 90;
  // The one snap that still matters is at the two ends, where a frontage road
  // running alongside the motorway heads the same way and is an equally valid
  // match. Hinting the direction of travel picks the carriageway that goes there.
  // The hint must be read from an anchor a corridor-length away, not the nearest
  // one: an interchange packs several anchors into ~100 m in near-random order
  // (the AP-7 leg starts with three inside 130 m, bearing 181/187/315 on a route
  // heading 33), so a close anchor hints the opposite carriageway.
  const BEARING_HINT_MIN_KM = 1;
  const COINCIDENT_KM = 0.01;
  // Compared against leg.km, which is already crow-flight * CAR_FACTOR. With no
  // vias left to inflate it, anything past this is OSRM snapping to a road it
  // could not leave, and the straight line is the better lie.
  const MAX_DETOUR_RATIO = 1.6;

  function bearingDeg(a, b) {
    const r = Math.PI / 180;
    const y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
    const x = Math.cos(a[0] * r) * Math.sin(b[0] * r) -
      Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  // Direction of travel at each end of the leg, read off the first corridor
  // anchor far enough out to carry the corridor's direction rather than the
  // local scatter. A leg shorter than the hint distance falls back to its own
  // end-to-end bearing.
  function bearingsParam(path) {
    const end = path.length - 1;
    let i = 1;
    while (i < end && haversineKm(path[0], path[i]) < BEARING_HINT_MIN_KM) i++;
    let j = end - 1;
    while (j > 0 && haversineKm(path[j], path[end]) < BEARING_HINT_MIN_KM) j--;
    const hint = (a, b) => (haversineKm(a, b) < COINCIDENT_KM
      // Coincident anchors give no direction; let OSRM snap freely there.
      ? "0,180"
      : `${Math.round(bearingDeg(a, b))},${BEARING_RANGE_DEG}`);
    return `${hint(path[0], path[i])};${hint(path[j], path[end])}`;
  }

  async function streetGeometry(path, legKm) {
    const pts = [path[0], path[path.length - 1]];
    const key = pts.map((p) => p[0].toFixed(4) + "," + p[1].toFixed(4)).join(";");
    if (RJ.streetCache.has(key)) return RJ.streetCache.get(key);
    const coords = pts.map((p) => `${p[1]},${p[0]}`).join(";");
    const params = `overview=full&geometries=geojson&bearings=${bearingsParam(path)}`;
    try {
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?${params}`);
      const d = await r.json();
      if (d.code !== "Ok" || !d.routes || !d.routes[0]) { RJ.streetCache.set(key, null); return null; }
      if (legKm > 0 && d.routes[0].distance / 1000 > legKm * MAX_DETOUR_RATIO) {
        RJ.streetCache.set(key, null); return null;
      }
      const geo = d.routes[0].geometry.coordinates.map((c) => [c[1], c[0]]);
      RJ.streetCache.set(key, geo);
      return geo;
    } catch (e) { RJ.streetCache.set(key, null); return null; }
  }

  // ---- results: the 3 options live in the bottom snap sheet --------------
  function resultsSheet() { return document.querySelector(".sidebar.routing"); }
  function optionsBox() {
    const sheet = resultsSheet();
    if (!sheet) return null;
    let body = sheet.querySelector(".sheet-body");
    // Replace the placeholder body with our options container once we have routes.
    // The share button carries no data-share-url: the delegated handler in
    // base.html falls back to the current URL, which updateShareUrl() keeps as the
    // /dir/<from>/<to> permalink for whatever route is currently shown.
    if (!body.querySelector(".rp-options")) {
      // #516: the planner's Share button (0.3% of route searches) is the one
      // pre-trip moment a second person could be brought in. English-only A/B
      // on the label; the arm also gets its own share context, so both the
      // share_click event and the recipient's ?ref= split by arm.
      const shareVariant =
        window.__LANG__ && window.__LANG__ !== "en"
          ? "control-i18n"
          : hmVariant("route-share-label-v1", ["control", "companion"]);
      const shareCompanion = shareVariant === "companion";
      hmTrack("route_share_shown", { variant: shareVariant });
      body.innerHTML =
        '<div class="rp-sheet-head">' +
        '<h3 class="rp-sheet-title">' + T("Routes") + '</h3>' +
        '<button type="button" class="share-btn" data-share-context="' + (shareCompanion ? "route-companion" : "route") + '" data-share-title="' + T("Hitchhiking route – Hitchwiki Maps") + '">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>' +
        '<span class="share-btn-label">' + (shareCompanion ? T("Going with someone? Send them this route") : T("Share")) + '</span></button>' +
        '</div>' +
        '<button type="button" class="rp-start-cta" hidden>' +
        '<i class="fa-solid fa-thumbs-up" aria-hidden="true"></i> ' +
        T("Start hitchhiking at the first spot") + '</button>' +
        '<div class="rp-intent" aria-label="' + T("When do you plan to hitchhike?") + '">' +
        '<span class="rp-intent-label">' + T("When do you plan to hitchhike? (optional)") + '</span>' +
        '<div class="rp-intent-choices">' +
        '<button type="button" data-intent="today">' + T("Today") + '</button>' +
        '<button type="button" data-intent="this-week">' + T("This week") + '</button>' +
        '<button type="button" data-intent="exploring">' + T("Just exploring") + '</button>' +
        '</div></div>' +
        '<div class="rp-options"></div>';
    }
    return body.querySelector(".rp-options");
  }
  function showResultsSheet() {
    const sheet = resultsSheet();
    if (!sheet) return;
    // Keep the user's chosen snap height across re-computes and across
    // re-showing after a spot pane closes; only pick a default on first open.
    const hasSnap = /\bsnap-/.test(sheet.className);
    if (typeof bar === "function") bar(".sidebar.routing"); else sheet.classList.add("visible");
    if (!hasSnap) {
      const snaps = typeof ROUTING_SHEET_SNAPS !== "undefined" ? ROUTING_SHEET_SNAPS : { half: 55, full: 0 };
      if (typeof setSheetSnap === "function") setSheetSnap(sheet, "half", snaps);
    }
    if (typeof updateBottomPaneVar === "function") updateBottomPaneVar();
  }
  // Re-show the route view after a spot pane (opened from a route marker) closes:
  // the drawn route layers were never removed, so just reopen the options sheet
  // and restore the shareable #dir URL (the spot click had swapped it for ?lat,lon).
  function showAgain() {
    if (!RJ.active || !RJ.routes.length) return;
    showResultsSheet();
    updateShareUrl();
  }
  function hideResultsSheet() {
    const sheet = resultsSheet();
    if (sheet) sheet.classList.remove("visible");
  }
  // "Details" expands the route into a step-by-step itinerary. Selecting the route
  // as well, so the map always shows what the open itinerary describes.
  // Full-screen "cardboard sign": the destination town name as large as fits,
  // to hold up at the roadside. Tap inverts (white-on-black reads better at dusk).
  function signName() {
    const label = (RJ.dest && RJ.dest.label) || "";
    return label.split(",")[0].trim();
  }
  // opts.final: the final destination, shown small under a first-drop-off-town sign;
  // opts.ll: where `name` is, for the local-script lookup (defaults to the destination).
  function openSign(source, leg, nameOverride, opts) {
    opts = opts || {};
    const name = nameOverride || signName();
    if (!name || typeof document === "undefined") return;
    const ov = document.createElement("div");
    ov.className = "hm-sign";
    ov.innerHTML = `<div class="hm-sign-text"></div>
      <div class="hm-sign-bar"><button type="button" class="hm-sign-print">${T("Print")}</button>
      <button type="button" class="hm-sign-close">${T("Close")}</button></div>`;
    const txt = ov.querySelector(".hm-sign-text");
    txt.textContent = name;
    if (opts.final) {
      const fin = document.createElement("div");
      fin.className = "hm-sign-final";
      fin.style.cssText = "font-size:20px;text-align:center;opacity:.6;margin-top:8px";
      fin.textContent = "→ " + opts.final;
      txt.after(fin);
    }
    document.body.appendChild(ov);
    const fit = () => {
      let size = 400;
      txt.style.fontSize = size + "px";
      while (size > 16 && (txt.scrollWidth > ov.clientWidth * 0.92 || txt.scrollHeight > ov.clientHeight * 0.7)) {
        size = Math.floor(size * 0.9);
        txt.style.fontSize = size + "px";
      }
    };
    fit();
    window.addEventListener("resize", fit);
    let lock = null;
    if (navigator.wakeLock) navigator.wakeLock.request("screen").then(l => { lock = l; }).catch(() => {});
    const close = () => {
      window.removeEventListener("resize", fit);
      if (lock) lock.release().catch(() => {});
      ov.remove();
    };
    ov.querySelector(".hm-sign-close").addEventListener("click", e => { e.stopPropagation(); close(); });
    ov.querySelector(".hm-sign-print").addEventListener("click", e => {
      e.stopPropagation();
      hmTrack("sign_printed", { source });
      document.body.classList.add("hm-printing-sign");
      window.print();
      document.body.classList.remove("hm-printing-sign");
    });
    ov.addEventListener("click", () => {
      ov.classList.toggle("hm-sign-inverted");
      hmTrack("sign_inverted", { source });
    });
    hmTrack("sign_opened", { source, leg, name: opts.final ? "next" : "final" });
    localSignName(name, opts.ll).then(local => {
      // Drivers read road signs in the local script ("София", "Praha"), not in the
      // hitchhiker's UI language: lead with that, keep the user's own name small below.
      if (!local || !ov.isConnected) return;
      txt.textContent = local;
      const sub = document.createElement("div");
      sub.className = "hm-sign-sub";
      sub.textContent = name;
      sub.style.cssText = "font-size:20px;text-align:center;opacity:.6;margin-top:8px";
      txt.after(sub);
      fit();
      hmTrack("sign_local_name", { source });
    });
    const dll = opts.ll || (RJ.dest && RJ.dest.latlng);
    const sll = RJ.start && RJ.start.latlng;
    if (dll && sll) {
      Promise.all([photonCountry(dll), photonCountry(sll)]).then(([dc, sc]) => {
        const code = crossBorderCode(dc, sc);
        hmTrack("sign_country", { source, cc: code ? "y" : "n" });
        if (!code || !ov.isConnected) return;
        const el = document.createElement("div");
        el.className = "hm-sign-cc";
        el.style.cssText = "font-size:28px;text-align:center;font-weight:700;margin-top:8px";
        el.textContent = "→ " + code;
        (ov.querySelector(".hm-sign-sub") || txt).after(el);
        fit();
      });
    }
  }
  // #1407: with several rides, a driver at the roadside is not going to the final
  // destination, only to the first drop-off town: show that, final destination small beneath.
  // #1806: shared by the route list and the in-ride waiting pill (same planned route).
  function openNearSign(source, i) {
    const rt = RJ.routes && RJ.routes[i];
    const carLegs = ((rt && rt.legs) || []).filter((l) => l.mode === "car");
    const fin = signName();
    if (carLegs.length < 2 || !carLegs[0].to || !photon || !photon.reverse) { openSign(source, i); return; }
    const c = carLegs[0].to;
    photon.reverse(L.latLng(c[0], c[1]), 4096, (results) => {
      const r = results && results[0], p = (r && r.properties) || {};
      const town = p.city || p.name || "";
      if (town && town !== fin) openSign(source, i, town, { final: fin, ll: c });
      else openSign(source, i);
    });
  }
  // Used by the in-ride waiting chip (inride.js, route/waiting-sign-v1): the destination from the last planned route, else asked for.
  if (typeof window !== "undefined") {
    window.hmOpenSign = function (source) {
      let name = signName();
      if (name && RJ.routes && RJ.routes.length) { openNearSign(source, RJ.highlight || 0); return; }
      if (!name) name = (window.prompt(T("Choose destination, or click on the map")) || "").trim();
      if (name) openSign(source, 0, name);
    };
  }
  // International vehicle distinguishing signs (the oval on a plate) by ISO 3166 alpha-2.
  const VEHICLE_CODES = { AL:"AL", AD:"AND", AT:"A", BY:"BY", BE:"B", BA:"BIH", BG:"BG", HR:"HR", CY:"CY", CZ:"CZ", DK:"DK", EE:"EST", FI:"FIN", FR:"F", DE:"D", GR:"GR", HU:"H", IS:"IS", IE:"IRL", IT:"I", XK:"RKS", LV:"LV", LI:"FL", LT:"LT", LU:"L", MT:"M", MD:"MD", MC:"MC", ME:"MNE", NL:"NL", MK:"NMK", NO:"N", PL:"PL", PT:"P", RO:"RO", RS:"SRB", SK:"SK", SI:"SLO", ES:"E", SE:"S", CH:"CH", TR:"TR", UA:"UA", GB:"GB" };
  // "→ CZ" when the destination is in another country than the start, else null.
  function crossBorderCode(destCc, startCc) {
    const d = (destCc || "").toUpperCase(), s = (startCc || "").toUpperCase();
    return d && s && d !== s && VEHICLE_CODES[d] ? VEHICLE_CODES[d] : null;
  }
  function photonCountry(ll) {
    if (!ll || typeof fetch === "undefined") return Promise.resolve(null);
    return fetch("https://photon.komoot.io/reverse?limit=1&lang=en&lat=" + ll[0] + "&lon=" + ll[1])
      .then(r => r.json())
      .then(j => { const p = j && j.features && j.features[0] && j.features[0].properties; return (p && p.countrycode) || null; })
      .catch(() => null);
  }
  // The destination's name as locally written, or null when it is the same as `name`
  // or can't be found (offline, no city at the point).
  function localSignName(name, ll) {
    const d = ll || (RJ.dest && RJ.dest.latlng);
    if (!d || typeof fetch === "undefined") return Promise.resolve(null);
    return fetch("https://photon.komoot.io/reverse?limit=1&lang=default&layer=city&radius=30&lat=" + d[0] + "&lon=" + d[1])
      .then(r => r.json())
      .then(j => {
        const p = j && j.features && j.features[0] && j.features[0].properties;
        // Only a real city: a wider radius otherwise returns districts ("Beyoğlu" for
        // Istanbul) or provinces, which would put a wrong name on the sign.
        const n = p && p.osm_value === "city" && p.name;
        return n && n.trim().toLowerCase() !== name.trim().toLowerCase() ? n.trim() : null;
      })
      .catch(() => null);
  }

  function toggleDetails(row, rt, i) {
    const steps = row.querySelector(".rp-steps");
    const btn = row.querySelector(".rp-details-btn");
    const open = steps.hidden;
    if (open && !steps.childElementCount) steps.appendChild(buildItinerary(rt));
    steps.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    btn.textContent = open ? T("Hide details") : T("Details");
    if (open) highlight(i);
  }

  // A node on the itinerary rail: an endpoint, or a spot where you get in or out
  // of a car. Spots link to their own page and open the spot sheet in place.
  function nodeRow(minutes, base, kind, label, c) {
    const li = document.createElement("li");
    li.className = "rp-step rp-node rp-node-" + kind;
    li.innerHTML = `
      <span class="rp-time">${fmtClock(new Date(base + minutes * 60000))}</span>
      <span class="rp-rail"><span class="rp-dotm"></span></span>
      <span class="rp-place"></span>`;
    const place = li.querySelector(".rp-place");
    if (kind === "start" || kind === "dest") {
      place.textContent = label || coordLabel(c);
    } else {
      const a = spotLink(c);
      place.appendChild(a);
      fillSpotLabel(a, c);
      // "Try to break the router" ask from the routing gang, in front of real planners:
      // coordinates at 2 decimals only, no free text.
      const flag = document.createElement("button");
      flag.type = "button"; flag.className = "rp-spot-flag";
      flag.textContent = T("Wrong stop?");
      flag.addEventListener("click", () => {
        hmTrack("route_spot_flagged", { lat2: c[0].toFixed(2), lon2: c[1].toFixed(2) });
        flag.textContent = T("Thanks, noted"); flag.disabled = true;
      });
      place.appendChild(flag);
      // #1339B: sticky 50/50 arm route-nav-v1: one navigation link under the FIRST suggested stop.
      if (!RJ._navDone) {
        RJ._navDone = true;
        const arm = hmVariant("route-nav-v1", ["off", "on"]);
        hmTrack("route_nav_shown", { arm: arm });
        if (arm === "on") {
          const nav = document.createElement("a");
          nav.className = "rp-spot-nav";
          nav.target = "_blank"; nav.rel = "noopener";
          const touch = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
          nav.href = touch ? `geo:${c[0]},${c[1]}?q=${c[0]},${c[1]}` : `https://www.google.com/maps/place/${c[0]},${c[1]}`;
          nav.textContent = T("Go to on Google Maps");
          nav.style.cssText = "display:block;font-size:.85em;margin-top:2px";
          nav.addEventListener("click", () => hmTrack("route_nav_clicked", { arm: arm, touch: (typeof window !== "undefined" && "ontouchstart" in window) ? "y" : "n" }));
          place.appendChild(nav);
        }
      }
    }
    return li;
  }

  // An edge on the rail: the walk or the ride between two nodes.
  function edgeRow(leg) {
    const li = document.createElement("li");
    li.className = "rp-step rp-edge rp-edge-" + leg.mode;
    const via = leg.mode === "car" ? leg.path.slice(1, -1) : [];
    // How many hitchhikers this ride is inferred from. Only worth saying when it
    // is the one that makes the route a guess rather than a pattern.
    const weak = leg.mode === "car" && leg.support < MIN_SUPPORT;
    li.innerHTML = `
      <span class="rp-time"></span>
      <span class="rp-rail"><span class="rp-line"></span></span>
      <span class="rp-edge-body">
        <span class="rp-edge-head"><i class="${leg.mode === "walk" ? WALK_ICON : RIDE_ICON}"></i>
          <b>${leg.mode === "walk" ? T("Walk") : T("Ride")}</b></span>
        <span class="rp-edge-sub">${fmtDist(leg.km)} · ${fmtTime(leg.minutes)}${
          weak ? ` · <span class="rp-weak">${T("1 logged ride")}</span>` : ""}</span>
      </span>`;
    if (weak) li.classList.add("rp-edge-weak");
    // On a ride leg, show what riders wrote about the spot it boards at.
    if (leg.mode === "car") fillLegEvidence(li.querySelector(".rp-edge-body"), leg.from);
    // Corridor spots the driver merely passes: worth listing (you can be dropped
    // at one), but noise by default — collapsed behind a count, as transit apps
    // collapse intermediate stops.
    if (via.length) {
      const body = li.querySelector(".rp-edge-body");
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "rp-via-toggle";
      toggle.textContent = T(via.length === 1 ? "{n} spot on the way" : "{n} spots on the way", { n: via.length });
      const list = document.createElement("ul");
      list.className = "rp-via"; list.hidden = true;
      via.forEach((c) => {
        const item = document.createElement("li");
        item.appendChild(spotLink(c));
        list.appendChild(item);
      });
      toggle.addEventListener("click", () => {
        list.hidden = !list.hidden;
        toggle.classList.toggle("open", !list.hidden);
        // Only pay for geocoding the corridor once the user asks to see it.
        if (!list.hidden) list.querySelectorAll("a").forEach((a, k) => fillSpotLabel(a, via[k]));
      });
      body.appendChild(toggle);
      body.appendChild(list);
    }
    return li;
  }

  // Waiting happens at the spot you just reached, before the car that boards
  // there. Its own row, so the clock times on the nodes stay consistent.
  function waitRow(min) {
    const li = document.createElement("li");
    li.className = "rp-step rp-edge rp-wait";
    li.innerHTML = `
      <span class="rp-time"></span>
      <span class="rp-rail"><span class="rp-line rp-line-wait"></span></span>
      <span class="rp-edge-body"><span class="rp-edge-head"><i class="fa-regular fa-clock"></i>
        <b>${T("Wait")}</b></span> <span class="rp-edge-sub">${T("about {time}", { time: fmtTime(min) })}</span></span>`;
    return li;
  }

  // Clock times assume you leave now; each leg and each wait advances the clock,
  // exactly as the ranking does (rt.totalMin is the same sum).
  function buildItinerary(rt) {
    const ol = document.createElement("ol");
    ol.className = "rp-itin";
    const base = Date.now();
    let t = 0;
    const legs = rt.legs;
    RJ._navDone = false;
    ol.appendChild(nodeRow(t, base, "start", RJ.start && RJ.start.label, legs[0].from));
    legs.forEach((leg, li) => {
      if (leg.waitMin > 0.5) { ol.appendChild(waitRow(leg.waitMin)); t += leg.waitMin; }
      ol.appendChild(edgeRow(leg));
      t += leg.minutes;
      const last = li === legs.length - 1;
      ol.appendChild(nodeRow(t, base, last ? "dest" : "spot",
        last ? (RJ.dest && RJ.dest.label) : null, leg.to));
    });
    return ol;
  }

  // A "today" answer is retained on-device (localStorage, same key the in-ride
  // tracker's own state lives under) for up to 12h and only through the end of
  // that calendar day — EXP-506 found "today" answerers convert to a journey
  // at 23% vs 0% for the other two choices, worth a same-day nudge for. Still
  // anonymous and same-device only: no server write, no cross-session id.
  // "this-week"/"exploring" clear any prior record instead — replanning with a
  // cooler answer should downgrade, not leave a stale "today" nudge armed.
  const ROUTE_INTENT_KEY = "hmRouteIntent";
  function readRouteIntent() {
    let raw;
    try { raw = localStorage.getItem(ROUTE_INTENT_KEY); } catch (e) { return null; }
    if (!raw) return null;
    let rec;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    if (!rec || rec.day !== todayLocal() || Date.now() - rec.ts > 12 * 3600000) {
      try { localStorage.removeItem(ROUTE_INTENT_KEY); } catch (e) {}
      return null;
    }
    return rec;
  }
  function writeRouteIntent(intent) {
    try {
      if (intent === "today") {
        localStorage.setItem(ROUTE_INTENT_KEY, JSON.stringify({ intent: intent, ts: Date.now(), day: todayLocal() }));
      } else {
        localStorage.removeItem(ROUTE_INTENT_KEY);
      }
    } catch (e) { /* private browsing / storage full: the nudge is a nice-to-have, not load-bearing */ }
  }
  function dismissRouteIntent() {
    const rec = readRouteIntent();
    if (!rec) return;
    try { rec.dismissed = true; localStorage.setItem(ROUTE_INTENT_KEY, JSON.stringify(rec)); } catch (e) {}
  }
  function todayLocal() {
    const d = new Date();
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }
  window.hmRouteIntent = { read: readRouteIntent, dismiss: dismissRouteIntent };

  function renderOptions() {
    const box = optionsBox();
    if (!box) return;
    box.innerHTML = "";
    // One anonymous, optional intent choice per rendered route result. A
    // "today" answer is retained on-device for the rest of the day (see
    // readRouteIntent/writeRouteIntent above) to drive an in-session nudge on
    // the start bar; the other two answers schedule nothing and retain nothing.
    const intent = resultsSheet() && resultsSheet().querySelector(".rp-intent");
    if (intent) {
      intent.dataset.answered = "";
      intent.querySelectorAll("[data-intent]").forEach(function (button) {
        button.classList.remove("rp-intent-selected");
        if (button.dataset.intentBound) return;
        button.dataset.intentBound = "1";
        button.addEventListener("click", function () {
          intent.querySelectorAll("[data-intent]").forEach(function (candidate) {
            candidate.classList.toggle("rp-intent-selected", candidate === button);
          });
          if (intent.dataset.answered) return;
          intent.dataset.answered = "1";
          hmTrack("route_intent_selected", { intent: button.dataset.intent });
          writeRouteIntent(button.dataset.intent);
          if (window.inride && window.inride.startLauncher) window.inride.startLauncher.renderIntentHint();
        });
      });
      hmTrack("route_intent_prompt_shown");
    }
    // #1254: "Planned N times" on routes along a common corridor (route_demand.json, 0.5 degree cells),
    // shown to half the devices; the other half logs "would show" so the two can be compared.
    (function () {
      const sheet = resultsSheet();
      if (!sheet || !RJ.start || !RJ.dest || sheet.querySelector(".rp-demand")) return;
      const cellOf = (ll) => [Math.floor(ll[0] / 0.5) * 0.5, Math.floor(ll[1] / 0.5) * 0.5];
      const a = cellOf(RJ.start.latlng), b = cellOf(RJ.dest.latlng);
      window.__hmRouteDemand = window.__hmRouteDemand || fetch("/route_demand.json").then((r) => r.json()).catch(() => null);
      window.__hmRouteDemand.then(function (data) {
        if (!data || !data.corridors) return;
        const hit = data.corridors.find((c) => Math.abs(c.from[0] - a[0]) < 0.01 && Math.abs(c.from[1] - a[1]) < 0.01 && Math.abs(c.to[0] - b[0]) < 0.01 && Math.abs(c.to[1] - b[1]) < 0.01);
        if (!hit || hit.requests < 20) return;
        let arm = "show";
        try {
          arm = localStorage.getItem("hmRouteDemandArm");
          if (arm !== "show" && arm !== "ctrl") { arm = Math.random() < 0.5 ? "show" : "ctrl"; localStorage.setItem("hmRouteDemandArm", arm); }
        } catch (e) {}
        const judgeEl = sheet.querySelector(".rp-options");
        if (arm === "show" && judgeEl && !sheet.querySelector(".rp-demand")) {
          const line = document.createElement("div");
          line.className = "rp-demand rp-intent-label";
          line.textContent = T("Planned {n} times in the last 3 months", { n: hit.requests });
          judgeEl.parentNode.insertBefore(line, judgeEl);
        }
        hmTrack("route_demand_label", { arm: arm, bucket: hit.requests >= 100 ? "100+" : hit.requests >= 50 ? "50-99" : "20-49" });
      });
    })();
    // Rank by core (hitching) time so the headline figures match the sort.
    const fastest = routeEnds(RJ.routes[0]).coreMin;
    RJ.routes.forEach((rt, i) => {
      const e = routeEnds(rt);
      const cars = rt.legs.filter((l) => l.mode === "car").length;
      const oneOff = rt.minSupport < MIN_SUPPORT;
      const distanceRatio = routeDistanceRatio(rt, RJ.start.latlng, RJ.dest.latlng);
      const circuitous = isCircuitous(rt, RJ.start.latlng, RJ.dest.latlng);
      const delta = i === 0 ? T("fastest") : "+" + fmtTime(e.coreMin - fastest);
      const mid = e.midWalkMin > 0.5 ? ` · ${T("{time} walk", { time: fmtTime(e.midWalkMin) })}` : "";
      const ends = endsLabel(rt);
      // Depart-now clock line, as a transit app shows it. rt.totalMin includes the
      // first/last-mile walks and every wait, so it is the honest door-to-door span.
      const depart = new Date();
      const arrive = new Date(depart.getTime() + rt.totalMin * 60000);
      const dayTag = arrive.toDateString() === depart.toDateString() ? "" : ` (${fmtDay(arrive)})`;
      // A <button> can't contain the buttons and links the itinerary needs, so the
      // card is a div and only its summary row is the route-selecting control.
      const row = document.createElement("div");
      row.className = "rp-option"; row.dataset.i = i;
      row.style.setProperty("--rc", ALT_COLORS[i % ALT_COLORS.length]);
      row.innerHTML = `
        <span class="rp-opt-bar"></span>
        <div class="rp-opt-body">
          <button class="rp-opt-summary" type="button">
            <span class="rp-opt-clock">${fmtClock(depart)}—${fmtClock(arrive)}${dayTag}</span>
            <span class="rp-opt-chips">${chipStrip(rt)}</span>
            <span class="rp-opt-head"><b>${fmtTime(e.coreMin)}</b> <span class="rp-opt-delta">${delta}</span></span>
            <span class="rp-opt-sub">${fmtDist(rt.carKm)}${mid} · ${T(cars === 1 ? "{n} ride" : "{n} rides", { n: cars })} · ${T("{n} min wait", { n: Math.round(rt.waitMin) })}</span>
            ${ends ? `<span class="rp-opt-ends">${ends}</span>` : ""}
            ${oneOff ? '<span class="rp-opt-weak"><i class="fa-solid fa-circle-info"></i>' +
              T("Includes a leg only one hitchhiker has logged") + "</span>" : ""}
            ${circuitous ? '<span class="rp-opt-indirect"><i class="fa-solid fa-route"></i>' +
              T("This route is about {ratio}× the straight-line distance", {
                ratio: distanceRatio.toFixed(1)
              }) + "</span>" : ""}
          </button>
          <button class="rp-details-btn" type="button" aria-expanded="false">${T("Details")}</button>
          <button class="rp-sign-btn" type="button">${T("Make a sign")}</button>
          <div class="rp-steps" hidden></div>
        </div>`;
      // Real clicks only (highlight() also runs when results render). Index and
      // count only, no coordinates: do multi-option planners look past option 1?
      // walk bucket (#1377): do people pick the cards that need a long walk? No coordinates.
      // #1394: coarse 0.5-degree A/B cells (same as route_judged) so implicit picks can join to corridors.
      const pairCells = () => {
        try {
          const c = (ll) => (Math.round(ll[0] * 2) / 2) + "," + (Math.round(ll[1] * 2) / 2);
          return { a_cell: c(RJ.start.latlng), b_cell: c(RJ.dest.latlng) };
        } catch (e) { return {}; }
      };
      const wk = rt.walkKm, walk = wk < 5 ? "lt5" : wk < 20 ? "5to20" : wk < 50 ? "20to50" : "gt50";
      row.querySelector(".rp-opt-summary").addEventListener("click", () => {
        hmTrack("route_option_picked", Object.assign({ idx: i, of: RJ.routes.length, walk: walk }, pairCells()));
        highlight(i);
      });
      row.querySelector(".rp-details-btn").addEventListener("click", () => {
        hmTrack("route_details_clicked", Object.assign({ idx: i, of: RJ.routes.length }, pairCells()));
        toggleDetails(row, rt, i);
      });
      row.querySelector(".rp-sign-btn").addEventListener("click", () => {
        trackCommit("sign", i);
        openNearSign("route", i);
      });
      box.appendChild(row);
    });
    // v1 put this button after all three (often tall) route cards and counted
    // assignment as exposure before the button entered the scroll viewport. On a
    // 390x844 production render it sat 741px below that viewport. Start a clean
    // assignment and count a view only when the repositioned CTA is actually visible.
    // Shipped to 100% (IDEAS #532): 8 taps on 98 real views (8%), additive button, no harm
    // signal. Still tagged variant "cta" so the event series stays continuous.
    const variant = "cta";
    hmTrack("route_start_cta_v2_assignment", { variant: variant });
    const cta = resultsSheet() && resultsSheet().querySelector(".rp-start-cta");
    if (cta) {
      cta.hidden = false;
      if (!cta.dataset.viewObserverAttached) {
        cta.dataset.viewObserverAttached = "1";
        if (typeof IntersectionObserver === "function") {
          const observer = new IntersectionObserver(function (entries) {
            if (!entries.some(function (entry) { return entry.isIntersecting; })) return;
            hmTrack("route_start_cta_v2_viewed", { variant: variant });
            observer.disconnect();
          }, { threshold: 0.5 });
          observer.observe(cta);
        } else {
          // The CTA now precedes the cards and is in the initial sheet viewport;
          // preserve measurement in older browsers without breaking the action.
          hmTrack("route_start_cta_v2_viewed", { variant: variant });
        }
      }
      cta.onclick = function () {
        const rt = RJ.routes[RJ.highlight || 0];
        const boarding = firstBoardingPoint(rt);
        if (!boarding || !window.inride || !window.inride.journeyFlow) return;
        hmTrack("route_start_cta_v2_clicked", { variant: variant, pos: window.__routeDrivePos || "none" });
        trackCommit("start", RJ.highlight || 0);
        close();
        window.inride.journeyFlow.startFromChoose(
          { lat: boarding[0], lon: boarding[1] },
          "route-results",
        );
      };
    }
    showResultsSheet();
  }

  // ---- map click while planning -----------------------------------------
  function onMapClick(e) {
    if (!RJ.active) return;
    // Backup for canvas hit-testing: ignore a map click that immediately follows
    // a route/tag click (which set RJ._pickAt) so selecting a route never drops a pin.
    if (RJ._pickAt && Date.now() - RJ._pickAt < 200) return;
    const latlng = [e.latlng.lat, e.latlng.lng];
    const field = RJ.activeField || "start";
    // Reverse-geocode for a friendly label; fall back to coordinates.
    setPoint(field, latlng, null);
    if (photon && photon.reverse) {
      photon.reverse(e.latlng, map.getZoom(), (results) => {
        if (results && results[0] && RJ[field]) {
          RJ[field].label = (results[0].name || "").split(",").slice(0, 2).join(",") || RJ[field].label;
          fieldInput(field).value = RJ[field].label;
        }
      });
    }
  }

  // ---- init --------------------------------------------------------------
  function init() {
    const btn = document.querySelector(".geocoder-route-btn");
    if (btn) {
      btn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); open(); }, true);
    }
    map.on("click", onMapClick);
    // The route pane's X is wired in map.js (setupRoutingSheet -> closeRoutingPane),
    // which calls RoutingUI.close(). Don't rebind it here: init() runs at script-parse
    // time, while setupRoutingSheet runs after loadMarkers() resolves, so anything we
    // set now would be overwritten a moment later.
    // Esc closes the planner.
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && RJ.active) close(); });
    // A shared/deep route link reopens the same route on load and on back/forward.
    // The canonical form lives in the path, so back/forward onto it is a popstate,
    // not a hashchange; only reopen when the planner isn't already showing it.
    if (!openFromUrl()) {
      // #1333: the pledge success note links here to let a driver see pickup spots along their road.
      if ((window.hmLandingRef || "").indexOf("pledge_drive") === 0) open();
      else setTimeout(maybeShowResumeChip, 2500);
    }
    window.addEventListener("hm:trip-ask", maybeShowTripAsk);
    maybeShowTripAsk();
    const reopen = () => {
      const p = routeFromUrl();
      if (!p) return;
      if (RJ.active && RJ.start && RJ.dest &&
          RJ.start.latlng[0] === p.from[0] && RJ.start.latlng[1] === p.from[1] &&
          RJ.dest.latlng[0] === p.to[0] && RJ.dest.latlng[1] === p.to[1]) return;
      openFromUrl();
    };
    window.addEventListener("hashchange", reopen);
    window.addEventListener("popstate", reopen);
  }

  function waitFor(cond, cb, tries) {
    tries = tries || 0;
    if (cond()) { cb(); return; }
    if (tries > 200) return;
    setTimeout(() => waitFor(cond, cb, tries + 1), 50);
  }
  waitFor(() => window.map && document.querySelector(".geocoder-route-btn") && typeof L !== "undefined", init);
})();
