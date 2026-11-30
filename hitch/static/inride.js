// In-ride hitching tracker. A localStorage-backed state machine layered on the
// map. State + timestamps survive reloads so timing keeps running across a long
// wait or an app restart. See docs/superpowers/specs/2026-07-02-in-ride-hitching-tracker-design.md
(function () {
  "use strict";

  // Analytics helper from base.html, resolved once through a local alias so this
  // file stays usable in a bare context where it is absent (same reasoning as
  // routing.js). Never let a missing tracker break the journey.
  const hmTrack = (typeof window !== "undefined" && window.hmTrack) || function () {};

  // map.js's tr() (client-side i18n, see hitch/static/map.js), guarded the same way:
  // this file is eval'd standalone by tests/inride_journey_end.test.js, in a sandbox
  // that never defines tr, so a bare call would throw ReferenceError. Falls back to
  // plain English with {placeholder}s substituted by hand.
  function T(text, vars) {
    if (typeof tr === "function") return tr(text, vars);
    if (!vars) return text;
    return Object.keys(vars).reduce((s, k) => s.split("{" + k + "}").join(vars[k]), text);
  }

  // Minutes a journey has been waiting, for analytics only. Rounded: the exact
  // second is noise, and a coarse number keeps event-data cardinality sane.
  function waitMinutes(j) {
    try {
      return Math.round(journeyStore.currentWaitMs(j, Date.now()) / 60000);
    } catch (e) {
      return 0;
    }
  }

  const KEY = "inride.journey";
  const PENDING_KEY = "inride.pendingStart"; // only across the login redirect
  const UNDO_TOAST_MS = 20000; // window for journeyFlow.start's undo toast (#16 slice 2); 5 s caught only 17% of mistaken starts (median cancel is 10.5 s in, EXP-571)

  const journeyStore = {
    get() {
      try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; }
    },
    set(j) { localStorage.setItem(KEY, JSON.stringify(j)); return j; },
    clear() { localStorage.removeItem(KEY); },

    // Active wait in ms: banked segments + the running segment (0 while paused).
    // Authoritative value for the timer/label so reloads AND pauses stay exact.
    currentWaitMs(j, nowMs) {
      if (!j) return 0;
      const running = j.waitSegmentStartMs ? nowMs - j.waitSegmentStartMs : 0;
      return (j.waitAccumMs || 0) + Math.max(0, running);
    },
  };

  // Durable queue of ride submissions that haven't reached the server yet. Lives in
  // localStorage beside the journey so a Finish/Give Up survives an offline stretch, a
  // reload, or an app restart. status:"failed" = permanent (validation) — not auto-retried.
  // Item shape: { id, kind:"finish"|"giveup", body, createdAt, attempts, lastError, status }.
  const OUTBOX_KEY = "inride.outbox";
  const outboxStore = {
    get() {
      try { const v = JSON.parse(localStorage.getItem(OUTBOX_KEY)); return Array.isArray(v) ? v : []; }
      catch (e) { return []; }
    },
    set(list) { localStorage.setItem(OUTBOX_KEY, JSON.stringify(list)); return list; },
    add(item) { const l = outboxStore.get(); l.push(item); outboxStore.set(l); return item; },
    remove(id) { outboxStore.set(outboxStore.get().filter((it) => it.id !== id)); },
    update(id, patch) {
      const l = outboxStore.get();
      const it = l.find((x) => x.id === id);
      if (!it) return null;
      Object.assign(it, patch);
      outboxStore.set(l);
      return it;
    },
    pending() { return outboxStore.get().filter((it) => it.status !== "failed"); },
    count() { return outboxStore.get().length; },
  };

  // Every ride this journey has logged so far, oldest first — one entry per Finish and
  // per Give Up. Kept because the whole journey, not the single leg, is what gets closed
  // out at the end: the success overlay needs the LAST ride's facts, and the auto-trip
  // needs all of them. Entry shape:
  //   { id (outbox item id), dTag (server d tag once uploaded), ride (share-card facts), at }
  // Reset by journeyFlow.start (a new journey) and by finalizeJourney (this one is done).
  //
  // Durable, and the d tag is written back into it, because a journey easily outlives the
  // page: a locked phone reloads the PWA between legs, which would otherwise lose the d
  // tags of the legs already uploaded and quietly drop them from the trip.
  const JOURNEY_LOG_KEY = "inride.journeyLog";
  const journeyLogStore = {
    get() {
      try { const v = JSON.parse(localStorage.getItem(JOURNEY_LOG_KEY)); return Array.isArray(v) ? v : []; }
      catch (e) { return []; }
    },
    set(list) { localStorage.setItem(JOURNEY_LOG_KEY, JSON.stringify(list)); return list; },
    add(entry) {
      const l = journeyLogStore.get();
      l.push(entry);
      journeyLogStore.set(l);
      return entry;
    },
    // Fill in the server-assigned d tag for one of the journey's rides once it uploads.
    noteDTag(itemId, dTag) {
      const l = journeyLogStore.get();
      const entry = l.find((e) => e.id === itemId);
      if (!entry || entry.dTag) return;
      entry.dTag = dTag;
      journeyLogStore.set(l);
    },
    clear() { localStorage.removeItem(JOURNEY_LOG_KEY); },
  };

  // A finished multi-ride journey waiting to be grouped into a trip server-side. Durable
  // because the rides may still be sitting in the outbox — a journey hitched through a
  // dead zone must still group itself once the phone reconnects, possibly days later.
  // Shape: { entries: [{ id, dTag|null }], createdAt }.
  const PENDING_TRIP_KEY = "inride.pendingTrip";
  const pendingTripStore = {
    get() {
      try {
        const v = JSON.parse(localStorage.getItem(PENDING_TRIP_KEY));
        return v && Array.isArray(v.entries) ? v : null;
      } catch (e) { return null; }
    },
    set(rec) { localStorage.setItem(PENDING_TRIP_KEY, JSON.stringify(rec)); return rec; },
    clear() { localStorage.removeItem(PENDING_TRIP_KEY); },
    // Fill in the server-assigned d tag for one of the rides once it has uploaded.
    noteDTag(itemId, dTag) {
      const rec = pendingTripStore.get();
      if (!rec) return;
      const entry = rec.entries.find((e) => e.id === itemId);
      if (!entry || entry.dTag) return;
      entry.dTag = dTag;
      pendingTripStore.set(rec);
    },
  };

  // Server-assigned Nostr d tags for rides uploaded in THIS page session, keyed by outbox
  // item id. The client uuid only pins the d tag's suffix (the server prefixes its source),
  // so the real value is knowable no earlier than the upload response — which is what the
  // share card's /ride/<d_tag> link and the auto-trip both need.
  const uploadedDTags = {};

  // ── GPS helper ───────────────────────────────────────────────────────────────
  // A GPS "fix" = up to 3 attempts. Timeout / position-unavailable → retry;
  // PERMISSION_DENIED (code 1) is terminal and rejects immediately so the caller
  // can fall back to a manual pin without pointlessly retrying.
  function getFixWithRetry({ tries = 3, timeout = 10000 } = {}) {
    if (!navigator.geolocation) return Promise.reject({ code: "no-api" });
    return new Promise((resolve, reject) => {
      let n = 0;
      const attempt = () => {
        n++;
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
          (err) => {
            // W3C PositionError: 1 = PERMISSION_DENIED (terminal, no retry),
            // 2 = POSITION_UNAVAILABLE, 3 = TIMEOUT. 2 and 3 need different
            // fixes so they are reported separately.
            if (err.code === 1) return reject({ code: "denied" });
            if (n < tries) return attempt();
            reject({ code: err.code === 3 ? "timeout" : "unavailable" });
          },
          { enableHighAccuracy: true, timeout, maximumAge: 0 }
        );
      };
      attempt();
    });
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────
  // Format milliseconds as HH:MM:SS for the waiting chip.
  function fmtHMS(ms) {
    const s = Math.floor(ms / 1000), h = Math.floor(s / 3600),
          m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return `${p(h)}:${p(m)}:${p(ss)}`;
  }

  // Stable id for an outbox item; also becomes the Nostr d_tag so retries are idempotent.
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0, v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  // buildFinishBody lives in ride_submit.js (loaded before this file) so it
  // can be unit-tested outside the DOM. Alias it locally to keep call sites unchanged.
  const buildFinishBody = window.RideSubmit.buildFinishBody;
  // Normalises Leaflet LatLng (.lng) and plain {lat, lon} to one shape. Every pin picker
  // output passes through this, so .lng never reaches a journey field or a POST body.
  const toLatLon = window.RideSubmit.toLatLon;

  // Weights + choice lists for the in-ride details sheet, fetched once. Kept module-level
  // so the sheet can render and score synchronously after load. Both are small and cached
  // by the browser; failures leave the sheet usable with empty pickers.
  let _scoreWeights = null;
  let _choices = null;
  function loadDemographicData() {
    const w = _scoreWeights
      ? Promise.resolve(_scoreWeights)
      : fetch("/static/ride_score_weights.json").then(function (r) { return r.json(); }).then(function (j) { _scoreWeights = j; }).catch(function () {});
    const c = _choices
      ? Promise.resolve(_choices)
      : fetch("/driver_info_choices.json").then(function (r) { return r.json(); }).then(function (j) { _choices = j; }).catch(function () {});
    return Promise.all([w, c]);
  }
  function demographicScores(fields) {
    if (!_scoreWeights || !window.RideScore) {
      return { driver: { pct: 0 }, vehicle: { pct: 0, bonusEligible: false }, total: 0, maxTotal: 0, pct: 0 };
    }
    return window.RideScore.computeScores(fields, _scoreWeights);
  }

  // Seal an in-ride overlay so taps on it never reach the Leaflet map. The dock/chip
  // float over the live map with no scrim, and every button tears the overlay down via
  // render(); on touch that lets Leaflet treat the tap as a map click, firing
  // handleMapClick's tap-to-nearest-spot and opening the spot *underneath* the button.
  // disableClickPropagation marks the pointer sequence so the map handler skips it —
  // the same guard map.js already applies to its other overlays.
  function sealTaps(el) {
    if (el && window.L && L.DomEvent) {
      L.DomEvent.disableClickPropagation(el);
      L.DomEvent.disableScrollPropagation(el);
    }
  }

  // POST a saved outbox body to /ride. Resolves with {status, json}; a thrown network
  // error resolves as {status:0} (not a rejection) so the flush loop can classify it.
  function submitBody(body) {
    // Test-mode dry-run (heatmap-button easter egg): never hit the network, so nothing
    // reaches the real DB / Nostr. Resolve as a success so the outbox + UI flow behaves
    // exactly as a real upload (chip clears, "saved", what's-next).
    if (localStorage.getItem("inride.testMode") === "1") {
      console.log("[test mode] skipped /ride POST", body);
      return Promise.resolve({ status: 200, json: { ok: true, d_tag: "test-" + (body.client_d_tag || "") } });
    }
    return fetch("/ride", {
      method: "POST",
      headers: { "X-Requested-With": "inride", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    })
      .then(function (r) {
        return r.json().then(
          function (j) { return { status: r.status, json: j }; },
          function () { return { status: r.status, json: null }; }
        );
      })
      .catch(function () { return { status: 0, json: null }; });
  }

  // Drain pending outbox items. Classification:
  //   success  (200 ok:true)             → remove
  //   permanent(400 ok:false !transient) → mark "failed" (needs manual retry/discard)
  //   transient(0 / 5xx / unparseable)   → keep, bump attempts, try again later
  // A single `flushing` guard prevents the interval + online-event + enqueue triggers
  // from overlapping and double-submitting the same item.
  let flushing = false;
  function flushOutbox() {
    if (flushing) return Promise.resolve();
    const items = outboxStore.pending();
    if (!items.length) return Promise.resolve();
    flushing = true;

    // Sequential (reduce) so we don't fan out N parallel POSTs on a flaky link.
    return items.reduce(function (chain, item) {
      return chain.then(function () {
        return submitBody(item.body).then(function (res) {
          if (res.json && res.json.ok) {
            // The ride actually reached the server. Finishing a journey only
            // queues it, so without this the funnel would report rides we never
            // received — a hitchhiker on a dead link looks identical to a success.
            hmTrack("journey_ride_uploaded", { kind: item.kind, attempts: item.attempts });
            if (item.recovered) hmTrack("journey_ride_recovered", { kind: item.kind });
            noteUploaded(item.id, res.json.d_tag);
            outboxStore.remove(item.id);
          } else if (res.status === 400 && res.json && res.json.transient !== true) {
            // Permanently rejected: this ride is lost unless someone intervenes.
            hmTrack("journey_ride_rejected", {
              kind: item.kind,
              attempts: item.attempts + 1,
              error: (res.json && res.json.error) || "unknown",
            });
            outboxStore.update(item.id, {
              status: "failed",
              lastError: (res.json && res.json.error) || T("Rejected"),
              attempts: item.attempts + 1,
            });
          } else {
            outboxStore.update(item.id, {
              lastError: (res.json && res.json.error) || T("Offline"),
              attempts: item.attempts + 1,
            });
          }
        });
      });
    }, Promise.resolve()).then(
      function () {
        flushing = false;
        if (window.inride.outboxUI) window.inride.outboxUI.refresh();
        // A journey waiting to be grouped may have just had its last ride land.
        tryCreateTrip();
      },
      function () { flushing = false; } // never leave the guard stuck on an unexpected throw
    );
  }

  // Record the d tag the server minted for an uploaded ride, everywhere that cares: the
  // in-memory map for this page, and the two durable records that outlive it.
  function noteUploaded(itemId, dTag) {
    if (!dTag) return;
    uploadedDTags[itemId] = dTag;
    journeyLogStore.noteDTag(itemId, dTag);
    pendingTripStore.noteDTag(itemId, dTag);
  }

  // Replaced below (on-load section) with the real interval starter. Declared here so the
  // capture flows can call it before that definition is reached at module-eval time.
  let startOutboxTimer = function () {};

  // Facts the share card draws from, pulled off the /ride body we already built so the
  // two can never disagree. A give-up body carries no destination and no ride times;
  // share_card.js treats those as absent and draws the pickup-only card.
  function rideFactsFromBody(body) {
    return {
      pickupLat: body.pickup_lat,
      pickupLon: body.pickup_lon,
      destLat: body.destination_lat,
      destLon: body.destination_lon,
      waitMin: body.wait,
      comment: body.comment || "",
      departedAt: body.datetime_ride,
      arrivedAt: body.arrival_datetime,
    };
  }

  // ── End of journey: success overlay + auto-grouped trip ──────────────────────
  // How long to wait for a ride's server d tag before the share card settles for linking
  // to the map instead. Nothing is blocked on this — see resolveDTag.
  const DTAG_WAIT_MS = 8000;
  // A pending trip whose rides never uploaded is dropped after this. Far longer than any
  // realistic offline stretch, and it stops a dead record retrying on every page load.
  const PENDING_TRIP_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

  // Resolves with the ride's server-assigned d tag once it uploads, or null when that
  // takes too long or never happens.
  //
  // A promise rather than a value because Give Up finalises the journey in the same
  // breath as queueing the ride: the upload is still in flight, and the d tag decides
  // only whether the share card links to /ride/<d_tag> or to the map. The overlay opens
  // immediately and this wait sits behind the card's own "Drawing your ride…" status,
  // instead of leaving the hitchhiker looking at a bare map for several seconds.
  function resolveDTag(itemId, known) {
    if (known || uploadedDTags[itemId]) return Promise.resolve(known || uploadedDTags[itemId]);
    if (navigator.onLine === false) return Promise.resolve(null);
    return new Promise(function (resolve) {
      const deadline = Date.now() + DTAG_WAIT_MS;
      const poll = setInterval(function () {
        if (uploadedDTags[itemId] || Date.now() > deadline) {
          clearInterval(poll);
          resolve(uploadedDTags[itemId] || null);
        }
      }, 300);
    });
  }

  // Show the map's success overlay — the same one a ride logged through the /ride form
  // gets — for the last ride of the journey. map.js owns the overlay; a context without
  // it (a unit test, an old cached page) simply gets none.
  function showJourneySuccess(entry) {
    if (!entry || typeof window.showPostSubmitOverlay !== "function") return;
    hmTrack("journey_success_shown", {});
    // An anonymous journey routes through the same one-time sign-up nudge an anonymously
    // logged past ride gets; everyone else goes straight to the share card.
    window.showPostSubmitOverlay(window.IS_LOGGED_IN ? "" : "anon", {
      ride: entry.ride,
      journey: true,
      dTag: resolveDTag(entry.id, entry.dTag),
    });
  }

  // POST the finished journey's rides to /auto-trip once every one of them has a server
  // d tag. Called after finalising a journey, after each outbox flush, on reconnect and
  // on load, so a journey logged offline groups itself as soon as the phone is back.
  let creatingTrip = false;
  function tryCreateTrip() {
    if (creatingTrip) return;
    const rec = pendingTripStore.get();
    if (!rec) return;
    if (Date.now() - rec.createdAt > PENDING_TRIP_MAX_AGE_MS) return pendingTripStore.clear();
    // Test mode never reaches the real /ride, so there are no real rides to group.
    if (localStorage.getItem("inride.testMode") === "1") return pendingTripStore.clear();

    const queued = new Set(outboxStore.pending().map(function (it) { return it.id; }));
    // A ride still queued may yet upload — wait for it rather than grouping a partial
    // journey we would then never be able to complete (a trip is written once).
    if (rec.entries.some(function (e) { return !e.dTag && queued.has(e.id); })) return;
    // Rides the outbox permanently rejected never got a d tag; the rest still form a trip.
    const dTags = rec.entries.map(function (e) { return e.dTag; }).filter(Boolean);
    if (dTags.length < 2) return pendingTripStore.clear();

    creatingTrip = true;
    fetch("/auto-trip", {
      method: "POST",
      headers: { "X-Requested-With": "inride", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ride_d_tags: dTags.join(",") }),
    })
      .then(function (r) {
        return r.json().then(
          function (j) { return { status: r.status, json: j }; },
          function () { return { status: r.status, json: null }; }
        );
      })
      .then(function (res) {
        creatingTrip = false;
        if (res.json && res.json.ok) {
          pendingTripStore.clear();
          hmTrack("journey_trip_created", { rides: dTags.length });
          if (typeof window.showTripCreated === "function") window.showTripCreated(res.json);
        } else if (res.status === 400) {
          // Permanently refused (too few groupable rides, or rides not ours to group).
          // Retrying can only produce the same answer.
          pendingTripStore.clear();
        }
        // Anything else — offline, 5xx — keeps the record for the next attempt.
      })
      .catch(function () { creatingTrip = false; });
  }

  // End of a tracked journey, however it ended: End Hitch, Give Up, cancelling a leg, or
  // discarding a stale one. Kept in one place so every exit closes the journey out the
  // same way rather than only the End Hitch button — what the hitchhiker produced is the
  // journey as a whole, not the leg they happened to stop on.
  function finalizeJourney(opts) {
    const log = journeyLogStore.get();
    const endedJourney = journeyStore.get();
    journeyStore.clear();
    journeyLogStore.clear();
    journeyUI.teardown();
    if (!log.length) return; // nothing was ever logged — a journey started by mistake
    flushOutbox(); // the last leg was very likely queued moments ago
    // Till 2026-11-24: a journey that started from a planned route (EXP-1331 tag) gets one "how did the route work?"
    // ask, shown by routing.js once the success overlays are closed. Once per planned route; nothing leaves the
    // device unless the hitchhiker answers.
    if ((!opts || opts.share !== false) && endedJourney && endedJourney.plan && endedJourney.plan !== "none") {
      try {
        const r = endedJourney.planRoute;
        if (r && Array.isArray(r.from) && Array.isArray(r.to) && localStorage.getItem("hmTripAsked") !== String(r.ts)) {
          localStorage.setItem("hmTripAsk", JSON.stringify({ from: r.from, to: r.to, ts: Date.now(), legs: log.length }));
          localStorage.setItem("hmTripAsked", String(r.ts));
          window.dispatchEvent(new Event("hm:trip-ask"));
        }
      } catch (e) { /* the ask is optional */ }
    }
    // More than one ride means these legs were one hitch, which is information the rides
    // on their own don't carry. Queue the grouping; the POST goes out once they upload.
    if (log.length > 1) {
      pendingTripStore.set({
        entries: log.map(function (e) { return { id: e.id, dTag: e.dTag || uploadedDTags[e.id] || null }; }),
        createdAt: Date.now(),
      });
      tryCreateTrip();
    }
    if (!opts || opts.share !== false) showJourneySuccess(log[log.length - 1]);
  }

  // Enqueue the finished ride durably, THEN proceed — the journey never blocks on the
  // network. The outbox flush (now + on reconnect) performs the actual upload. If the
  // enqueue happens while offline, reassure the user the ride is saved.
  function completeFinish(j, dest, finishMs) {
    // The successful end of the funnel: a ride is now queued for submission.
    // ride_min comes from the boarding timestamp, so it excludes waiting.
    hmTrack("journey_finished", {
      wait_min: Math.round((j.finalWaitMs || 0) / 60000),
      ride_min: j.gotRideMs ? Math.round((finishMs - j.gotRideMs) / 60000) : 0,
      leg: j.legIndex || 0,
      // IDEAS #1689: denominator for the route-trip ask (EXP-1694); "none" = not planned.
      plan: j.plan || "none",
    });
    offerTrailStops(function (stops) {
      enqueueFinish(j, dest, finishMs, stops);
    });
  }

  // maps#351 / #1207: the local route trail (never sent anywhere) can name the towns the
  // ride passed through, which turns a straight pickup→destination line into a routable
  // path. Offered once at Finish; nothing leaves the phone unless the rider taps Add, and
  // then only rounded (~1 km) town-level points, never the raw trail.
  function offerTrailStops(next) {
    const RT = window.RouteTrail;
    let cands = [];
    try { cands = RT ? RT.pickStopCandidates(RT.load(window.localStorage)) : []; } catch (e) { cands = []; }
    if (!cands.length) return next([]);
    hmTrack("trail_stops_offered", { n: cands.length });
    journeyUI.dialog({
      title: T("Add the towns you passed?"),
      body: T("Your route can improve the map for other hitchhikers. Only town names are saved, not your track."),
      centered: true,
      forced: true,
      actions: [
        { label: T("Add towns"), cls: "inr-go", onClick: function () {
          Promise.all(cands.map(function (p) {
            const lat = Math.round(p[0] * 100) / 100, lon = Math.round(p[1] * 100) / 100;
            const url = "https://photon.komoot.io/reverse?lat=" + lat + "&lon=" + lon + "&limit=1";
            return new Promise(function (resolve) {
              const t = setTimeout(function () { resolve(null); }, 4000);
              fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (g) {
                clearTimeout(t);
                const pr = (g && g.features && g.features[0] && g.features[0].properties) || {};
                const town = pr.city || pr.town || pr.village || pr.county || null;
                resolve(town ? lat + ", " + lon + " " + town : null);
              }).catch(function () { clearTimeout(t); resolve(null); });
            });
          })).then(function (labels) {
            const seen = {};
            const stops = labels.filter(function (l) {
              if (!l) return false;
              const name = l.replace(/^\S+, \S+ /, "");
              if (seen[name]) return false;
              seen[name] = 1;
              return true;
            });
            hmTrack("trail_stops_added", { n: stops.length });
            next(stops);
          });
        } },
        { label: T("Skip"), cls: "inr-grey", onClick: function () { hmTrack("trail_stops_skipped", {}); next([]); } },
      ],
    });
  }

  function enqueueFinish(j, dest, finishMs, stops) {
    const id = uuid();
    const body = buildFinishBody(j, dest, finishMs, id);
    if (stops && stops.length) body.ride_stops = JSON.stringify(stops);
    outboxStore.add({
      id: id, kind: "finish", createdAt: Date.now(), attempts: 0, lastError: null, status: "pending",
      body: body,
    });
    journeyLogStore.add({ id: id, dTag: null, ride: rideFactsFromBody(body), at: Date.now() });
    journeyUI.setFinishBusy(false);
    if (window.inride.outboxUI) window.inride.outboxUI.refresh();
    startOutboxTimer();
    if (navigator.onLine === false) journeyUI.toast("Saved — will upload when you're back online.");
    journeyFlow.whatsNext(dest);
    flushOutbox();
  }

  // ── journeyFlow ──────────────────────────────────────────────────────────────
  const journeyFlow = {};

  // Soft login gate: logged-in users go straight to start; anonymous users see a
  // prompt so they can choose to log in (and preserve the chosen spot across the
  // redirect) or carry on without an account. No hard block — anonymous is fine.
  const START_SOURCES = ["start-bar", "spot-sheet", "map-gesture", "route-results", "saved-spot"];
  function startSource(source) {
    return START_SOURCES.includes(source) ? source : "unknown";
  }
  // How far the start pin is from the device's last known GPS fix (set by map.js on
  // `locationfound`; never prompts for location). Bucketed so no coordinates are sent.
  // Answers "are spot-sheet starts tapped where the user stands?" (3.5% pickup rate vs 8.8%
  // for the start bar, research/journey-source-to-pickup-2026-10-02.md).
  function startDistBucket(p) {
    const d = window.hmDeviceLatLng;
    if (!d || typeof d.lat !== "number" || !p) return "unknown";
    const r = Math.PI / 180;
    const x = Math.sin((p.lat - d.lat) * r / 2) ** 2 +
      Math.cos(d.lat * r) * Math.cos(p.lat * r) * Math.sin((p.lon - d.lon) * r / 2) ** 2;
    const km = 12742 * Math.asin(Math.sqrt(x));
    return km < 1 ? "lt1" : km < 5 ? "1to5" : km < 50 ? "5to50" : "gt50";
  }
  // EXP-1300: how far the start is from the nearest known spot. "none" = spots not loaded yet.
  function startNearBucket(p) {
    try {
      const d = p && typeof window.hmNearestSpotM === "function" ? window.hmNearestSpotM(p.lat, p.lon) : null;
      if (d == null) return "none";
      return d < 150 ? "lt150" : d < 1000 ? "150to1k" : "gt1k";
    } catch (e) { return "none"; }
  }
  // EXP-1200: spot-sheet and route-results starts are tapped remotely (browsing) and then
  // run a wait timer nobody is standing beside: 76-88% end silently vs 63% for the start
  // bar. Half of those starts get an "Are you at this spot now?" check first. The arm sticks
  // per browser so a user never flips between behaviours.
  const AT_CHECK_SOURCES = ["spot-sheet", "route-results"];
  let pendingPinPlacement = ""; // set on picker confirm, consumed by the next journey_started
  // Read a stored A/B arm without assigning one (the experiment owns assignment); "na" if absent or blocked.
  function storedArm(key) {
    try { return localStorage.getItem(key) || "na"; } catch (e) { return "na"; }
  }
  let atCheckLabel = ""; // read by journey_started; "" for sources outside the experiment
  function atCheckArm() {
    try {
      let a = localStorage.getItem("hmAtSpotCheck");
      if (a !== "ask" && a !== "ctl") {
        a = Math.random() < 0.5 ? "ask" : "ctl";
        localStorage.setItem("hmAtSpotCheck", a);
      }
      return a;
    } catch (e) { return "ctl"; }
  }
  // Calls go(label) when the journey may start now; shows the question otherwise.
  // Within 1 km of the pin per an already-granted fix (never prompts): start silently.
  function atSpotCheck(p, source, go) {
    if (!AT_CHECK_SOURCES.includes(source)) return go("");
    if (atCheckArm() !== "ask") return go("ctl");
    const ask = function () {
      journeyUI.dialog({
        title: T("Are you at this spot now?"),
        body: "",
        centered: true,
        actions: [
          { label: T("Yes, start the timer"), cls: "inr-go", onClick: function () { go("ask"); } },
          {
            label: T("Not now"),
            cls: "inr-grey",
            onClick: function () { hmTrack("journey_at_check_not_yet", { source: source }); },
          },
        ].concat(window.RoutingUI && window.RoutingUI.openFrom ? [{
          // Not at the spot yet: offer the planner with this spot as the start (same hand-off as the spot-pane nudge).
          label: T("Plan a route from here"),
          cls: "inr-grey",
          onClick: function () {
            hmTrack("journey_at_check_plan_clicked", { source: source });
            window.RoutingUI.openFrom([p.lat, p.lon], null);
          },
        }] : []),
      });
    };
    if (!navigator.geolocation || !navigator.permissions || !navigator.permissions.query) return ask();
    let settled = false;
    const once = function (fn) { if (!settled) { settled = true; fn(); } };
    navigator.permissions.query({ name: "geolocation" }).then(function (st) {
      if (st.state !== "granted") return once(ask);
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          window.hmDeviceLatLng = window.hmDeviceLatLng || { lat: pos.coords.latitude, lon: pos.coords.longitude };
          const near = startDistBucket(p) === "lt1";
          once(near ? function () { go("skipped_near"); } : ask);
        },
        function () { once(ask); },
        { enableHighAccuracy: false, timeout: 4000, maximumAge: 300000 }
      );
    }).catch(function () { once(ask); });
  }
  // Seed window.hmDeviceLatLng from an ALREADY-GRANTED geolocation permission, so
  // startDistBucket can answer for visitors who never tapped the locate button (87% of
  // spot-sheet starts read "unknown", research/journey-start-distance-2026-10-29.md).
  // Never prompts: without a granted permission (or the Permissions API) it does nothing.
  const rehydrateGeo = {
    _sent: false,
    watch: function (j, ageMs, tries) {
      if (this._sent) return;
      tries = tries || 0;
      if (!window.hmDeviceLatLng) {
        if (tries < 10) setTimeout(function () { rehydrateGeo.watch(j, ageMs, tries + 1); }, 1500);
        return;
      }
      this._sent = true;
      hmTrack("journey_rehydrated_geo", {
        km: startDistBucket(j.pickup),
        first: j.firstJourney ? "yes" : "no",
        age: ageMs < 3600000 ? "lt1h" : ageMs < 6 * 3600000 ? "1to6h" : "6to24h",
      });
    },
  };
  function seedDeviceLocation() {
    if (window.hmDeviceLatLng || !navigator.geolocation) return;
    if (!navigator.permissions || !navigator.permissions.query) return;
    navigator.permissions.query({ name: "geolocation" }).then(function (status) {
      if (status.state !== "granted") return;
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          if (!window.hmDeviceLatLng) {
            window.hmDeviceLatLng = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          }
        },
        function () { /* denied/timeout — stay "unknown" */ },
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
      );
    }).catch(function () { /* Permissions API can throw on some WebViews */ });
  }
  journeyFlow.startFromChoose = function (latlng, source) {
    const p = toLatLon(latlng);
    source = startSource(source);
    atSpotCheck(p, source, function (label) {
      atCheckLabel = label;
      journeyFlow.startFromChooseChecked(p, source);
    });
  };
  journeyFlow.startFromChooseChecked = function (p, source) {
    // Callers pass either a Leaflet LatLng (map.js, entry gestures) or {lat, lon}
    // (pinConfirm); startFromChoose normalised it, so the redirect stash below can't
    // store lon: undefined and silently lose the chosen spot across login.
    if (window.IS_LOGGED_IN) return journeyFlow.beginWithCoHitchers(p, source);
    hmTrack("journey_track_prompt_shown", { source: source });
    journeyUI.dialog({
      title: T("Track your rides?"),
      body: T("Log in to keep your ride history, or just continue anonymously."),
      centered: true,
      actions: [
        // Anonymous is the primary (first, green) choice, login the secondary one (#1817).
        // Fleet-free 28 d to 2026-11-30: 283 prompt outcomes, 27 chose "Log in", and
        // journey_login_resume (a logged-in return that actually resumes the journey)
        // fired 0 times out of 294 prompt shows -- so the green "Log in" led nobody back
        // into a tracked journey. Handlers and analytics events are unchanged; only
        // order and emphasis move, so the outcome split stays comparable.
        {
          label: T("Continue anonymously"),
          cls: "inr-go",
          onClick: () => {
            hmTrack("journey_track_prompt_outcome", { outcome: "anonymous" });
            journeyFlow.beginWithCoHitchers(p, source);
          },
        },
        {
          label: T("Log in"),
          cls: "inr-grey",
          onClick: () => {
            hmTrack("journey_track_prompt_outcome", { outcome: "login" });
            // Stash the chosen pickup so we can resume after the redirect back.
            localStorage.setItem(
              PENDING_KEY,
              JSON.stringify({ lat: p.lat, lon: p.lon, source: source, at: Date.now() }),
            );
            window.location.href = "/login?next=/";
          },
        },
      ],
      // A stray scrim tap used to lose the pin the hitchhiker just placed with no
      // way back to it and nothing recorded — the two buttons above are the only
      // paths that started a journey. "No hard block, anonymous is fine" (see the
      // comment above) already says what an unresolved choice should default to;
      // this just makes a dismissal actually take that default instead of losing
      // the journey outright. Distinguished from the explicit buttons in analytics
      // (outcome: "dismissed") so the two are not conflated. Checking `reason ===
      // "scrim"` rather than "not button" on purpose: dialog() calls onClose(undefined)
      // when a *different* dialog force-closes this one (the "one dialog at a time"
      // guard at the top of dialog()), which must not silently start a journey the
      // hitchhiker never chose to start.
      onClose: (reason) => {
        if (reason !== "scrim" && reason !== "cancel-x") return;
        hmTrack("journey_track_prompt_outcome", { outcome: "dismissed" });
        // Dismissing this optional account prompt already means "continue
        // anonymously". Do not immediately replace it with the optional
        // co-hitchhiker sheet: live funnel data showed that second sheet became
        // another hidden stop (only 2/13 dismissals reached journey_started).
        // Start with an empty companion list; the explicit anonymous button still
        // opens the co-hitchhiker sheet for people who choose that path.
        journeyFlow.start(p, [], source);
      },
    });
  };

  // Bank the running wait segment and freeze the timer — paused time is never
  // counted toward the recorded wait. State transitions: waiting → paused.
  journeyFlow.pause = function () {
    const j = journeyStore.get(); if (!j || j.state !== "waiting") return;
    // Bank the active segment and stop the clock so a break/overnight is excluded.
    j.waitAccumMs = journeyStore.currentWaitMs(j, Date.now());
    // Paused time is excluded from the recorded wait, so a heavily used pause
    // would mean reported waits understate real roadside time.
    hmTrack("journey_paused", { wait_min: waitMinutes(j) });
    j.waitSegmentStartMs = null; j.state = "paused";
    journeyUI.render(journeyStore.set(j));
  };

  // Restart the wait segment from now — continues from where it froze. State: paused → waiting.
  journeyFlow.resume = function () {
    const j = journeyStore.get(); if (!j || j.state !== "paused") return;
    hmTrack("journey_resumed", { wait_min: waitMinutes(j) });
    j.waitSegmentStartMs = Date.now(); j.state = "waiting";
    journeyUI.render(journeyStore.set(j));
  };

  // #820: cohort tags for journey outcome events. "yes"/"no" strings so Umami's values API
  // can split on them (a boolean false reads as a missing property there).
  function cohortProps(j) {
    return {
      // EXP-1331: did a planner route precede this journey, and how far from its stops (buckets only).
      plan: j && j.plan ? j.plan : "none",
      pd: j && j.pd ? j.pd : "na",
      first: j && j.firstJourney ? "yes" : "no",
      li: window.IS_LOGGED_IN ? "yes" : "no",
      source: startSource(j && j.source),
      // IDEAS #1182: end events could not be split by company; only journey_started carried it.
      co_hitchhikers: j && j.coHitchhikers ? j.coHitchhikers.length : 0,
      // #1290: return-ask arm (none|ask|na) so the control's outcomes can be counted.
      ra: j && j.returnAskArm ? j.returnAskArm : "na",
      // #1292: star-optional arm on the Got a Ride sheet (ctrl|opt|na).
      ro: j && j.ratingOptArm ? j.ratingOptArm : "na",
      // EXP-1200: at-spot-check arm (ask|ctl|skipped_near|na).
      ac: j && j.atCheck ? j.atCheck : "na",
    };
  }

  // True only for this browser's very first journey (#651): the waiting-screen
  // "people who've done it" row is for a first-timer who has waited a while.
  function markFirstJourney() {
    try {
      const n = parseInt(localStorage.getItem("hm_journeys_started") || "0", 10) || 0;
      localStorage.setItem("hm_journeys_started", String(n + 1));
      return n === 0;
    } catch (e) { return false; }
  }

  // Seed the waiting journey. Pickup = the chosen latlng; wait timer starts now.
  // EXP-1331: plan-to-road link. routing.js keeps the last planned route (and its stop hints) in
  // localStorage; tag a journey start with how recent that plan is and how far the start is from a
  // planned stop. Buckets only, no coordinates leave the device.
  function planToRoadTag(p) {
    const none = { plan: "none", pd: "na" };
    try {
      const rec = JSON.parse(localStorage.getItem("hmLastRoute") || "null");
      if (!rec || !isFinite(rec.ts)) return none;
      const age = Date.now() - rec.ts;
      if (age < 0 || age > 14 * 86400000) return none;
      const plan = age < 6 * 3600000 ? "s" : "d";
      const spots = Array.isArray(rec.spots) ? rec.spots : [];
      if (!spots.length || !p) return { plan: plan, pd: "na" };
      const R = Math.PI / 180;
      let best = Infinity;
      spots.forEach(function (s) {
        const dx = (s[1] - p.lon) * Math.cos(p.lat * R), dy = s[0] - p.lat;
        best = Math.min(best, Math.sqrt(dx * dx + dy * dy) * 111.2);
      });
      return { plan: plan, pd: best < 0.3 ? "lt03" : best < 2 ? "lt2" : best < 20 ? "lt20" : "far" };
    } catch (e) { return none; }
  }

  function planRouteOf() {
    try {
      const r = JSON.parse(localStorage.getItem("hmLastRoute") || "null");
      if (r && Array.isArray(r.from) && Array.isArray(r.to) && isFinite(r.ts)) return { from: r.from, to: r.to, ts: r.ts };
    } catch (e) { /* optional */ }
    return null;
  }

  journeyFlow.start = function (latlng, coHitchhikers, source) {
    // Accepts a Leaflet LatLng or {lat, lon} — see toLatLon.
    const p = toLatLon(latlng);
    const planTag = planToRoadTag(p);
    // A fresh journey logs nothing yet. nextRide deliberately does NOT do this: its legs
    // belong to the journey already in progress.
    journeyLogStore.clear();
    const j = journeyStore.set({
      state: "waiting",
      pickup: { lat: p.lat, lon: p.lon },
      coHitchhikers: coHitchhikers || [],
      waitAccumMs: 0,
      waitSegmentStartMs: Date.now(),
      gotRideMs: null,
      finalWaitMs: null,
      details: null,
      legIndex: 0,
      source: startSource(source),
      firstJourney: markFirstJourney(),
      plan: planTag.plan,
      pd: planTag.pd,
      // Till 2026-11-24: the planned route this journey followed, kept so the after-trip ask is about this route even
      // if another one is looked up on the way.
      planRoute: planTag.plan !== "none" ? planRouteOf() : null,
      // EXP-1200: the at-spot-check arm this journey started under, so got-ride/gave-up can be
      // split by arm (it was only on journey_started, so rides-per-start could not be read).
      atCheck: atCheckLabel || "na",
    });
    // Entry point of the in-ride funnel. This is a second, separate contribution
    // path from the /ride form — a journey that reaches Finish or Give up submits
    // a ride without ever touching add_ride_clicked.
    hmTrack("journey_started", {
      co_hitchhikers: (coHitchhikers || []).length,
      source: startSource(source),
      dist: startDistBucket(p),
      // Umami's values API reads one property at a time, so the source x dist
      // split (are spot-sheet starts remote taps?) needs its own joint key.
      source_dist: startSource(source) + ":" + startDistBucket(p),
      at_check: atCheckLabel,
      pl: pendingPinPlacement || "none",
      near: startNearBucket(p),
      first: j.firstJourney ? "yes" : "no",
      li: window.IS_LOGGED_IN ? "yes" : "no",
      plan: j.plan,
      pd: j.pd,
      // EXP-1334/route-demand: the sticky planner arms (route-none-road-v1, hmRouteDemandArm), read without
      // assigning one ("na" if never exposed), so journey starts can be compared between arms.
      rnr: storedArm("hm_ab_route-none-road-v1"),
      rd: storedArm("hmRouteDemandArm"),
    });
    pendingPinPlacement = "";
    atCheckLabel = ""; // one-shot: a later start from another path must not inherit it
    journeyUI.render(j);
    // #16 slice 2 (EXP-505): 224/296 cancellations are an accidental Start, self-reported
    // seconds later through the full "End journey?" dialog. Give the same correction a
    // one-tap, un-tracked path for the next few seconds instead of taxing it with that
    // round trip. Guarded by waitSegmentStartMs so a stale toast from an earlier start
    // can never undo a *different*, already-progressed journey (resume, a later leg).
    journeyUI.undoToast(T("Started tracking"), function () {
      const cur = journeyStore.get();
      if (!cur || cur.state !== "waiting" || cur.legIndex !== 0 || cur.waitSegmentStartMs !== j.waitSegmentStartMs) return;
      hmTrack("journey_start_undo", Object.assign({ source: startSource(source) }, cohortProps(cur)));
      journeyStore.clear();
      journeyUI.render(null);
    });
  };

  // Show the co-hitcher modal, then seed the journey with whoever was added.
  journeyFlow.beginWithCoHitchers = function (latlng, source) {
    journeyUI.coHitcherSheet(function (coHitchhikers) {
      journeyFlow.start(latlng, coHitchhikers, source);
    });
  };

  // Ends the journey via the dock's × — offers to salvage a real outcome first instead of
  // only discarding. journey_cancelled turned out to be the single most common way a
  // journey ends (146 of 210 journey_started in a 28d window — more than journey_got_ride
  // (74) and journey_gave_up (12) combined), but the old flow gave "I got picked up before
  // I could tap anything else" and "I tapped Start by mistake" the exact same one button,
  // so a real ride behind a cancel went unrecorded. Discard (no track, no data) is still
  // one tap away via the dialog's own dismiss (× / scrim tap) — same as declining the old
  // window.confirm.
  journeyFlow.cancel = function () {
    const j = journeyStore.get();
    if (!j) return;
    // #452 slice 2: the only prior signal was journey_cancelled itself, which fires
    // only from the dialog's third button — so there was no way to tell a 10-second
    // read-the-dialog-and-choose from an instant reflex tap on whichever button is
    // under the thumb. This event fires every time the dialog opens, regardless of
    // which of the three buttons (or the scrim/close) ends it, so the "mistake" rate
    // can be read as a share of opens instead of an absolute count.
    hmTrack("journey_cancel_dialog_shown", { from_state: j.state, wait_min: waitMinutes(j), leg: j.legIndex || 0 });
    journeyUI.dialog({
      title: T("End this journey?"),
      body: T("How did it go?"),
      centered: true,
      cancelButton: true,
      actions: [
        {
          label: T("Got a ride"),
          cls: "inr-go",
          onClick: function () {
            // gotRide only accepts state "waiting"; resume first if paused so the
            // existing state machine handles the transition unchanged.
            if (j.state === "paused") journeyFlow.resume();
            journeyUI.rideDetailsSheet(function (details) { journeyFlow.gotRide(details); });
          },
        },
        {
          label: T("Wasn't picked up"),
          cls: "inr-ghost",
          onClick: function () { journeyFlow.giveUp(); },
        },
        {
          label: T("No, it was a mistake — don't save"),
          cls: "inr-grey",
          onClick: function () { journeyFlow._discardCancel(j); },
        },
      ],
    });
  };

  // The true discard path (formerly the whole of `cancel`): logs journey_cancelled and
  // ends the journey without submitting a ride. Kept separate so the dialog's third
  // button reads as one clear action rather than an inline closure duplicating the
  // tracking call.
  journeyFlow._discardCancel = function (j) {
    // The silent loss: a started journey that produces no ride at all. Distinct
    // from give-up, which does submit one — so this is the count that says how
    // much real hitchhiking the tracker records but never publishes.
    hmTrack("journey_cancelled", Object.assign({ from_state: j.state, wait_min: waitMinutes(j), leg: j.legIndex || 0 }, cohortProps(j)));
    // Only the *current* leg's wait is thrown away. Earlier legs of the same journey are
    // already-logged rides, so this still ends the journey properly — success overlay and
    // auto-trip included — rather than silently dropping what was recorded.
    finalizeJourney({ share: true });
  };

  // Gave up waiting. Capture a rating + comment inline (no redirect — the /ride form
  // won't load offline), then enqueue a destination-less ride (backend stores NaN dest).
  // The wait is pause-aware and frozen at give-up time.
  journeyFlow.giveUp = function () {
    const j = journeyStore.get(); if (!j) return;
    const waitMin = Math.round(journeyStore.currentWaitMs(j, Date.now()) / 60000);
    // 0-1 min give-ups are mostly button try-outs and would be published as a failure at this spot (#1694):
    // offer the existing "mistake, don't save" exit first. Existing strings only.
    if (waitMin <= 1 && !journeyFlow._giveUpConfirmed) {
      journeyUI.dialog({
        title: T("Wasn't picked up"),
        body: "",
        centered: true,
        actions: [
          { label: T("Wasn't picked up"), cls: "inr-ghost", onClick: function () {
            journeyFlow._giveUpConfirmed = true;
            try { journeyFlow.giveUp(); } finally { journeyFlow._giveUpConfirmed = false; }
          } },
          { label: T("No, it was a mistake — don't save"), cls: "inr-grey", onClick: function () { journeyFlow._discardCancel(j); } },
        ],
      });
      return;
    }
    // Tracked inside the sheet callback, not before it: opening the give-up sheet
    // and then backing out of it is not giving up, and counting it as such would
    // overstate the failure rate.
    journeyUI.giveUpSheet(function (details) {
      hmTrack("journey_gave_up", Object.assign({ wait_min: waitMin, leg: j.legIndex || 0 }, cohortProps(j)));
      const id = uuid();
      const body = window.RideSubmit.buildGiveUpBody(j, waitMin, details, id);
      outboxStore.add({
        id: id, kind: "giveup", createdAt: Date.now(), attempts: 0, lastError: null, status: "pending",
        body: body,
      });
      journeyLogStore.add({ id: id, dTag: null, ride: rideFactsFromBody(body), at: Date.now() });
      if (window.inride.outboxUI) window.inride.outboxUI.refresh();
      startOutboxTimer();
      if (navigator.onLine === false) journeyUI.toast("Saved — will upload when you're back online.");
      // Giving up ends the journey, so it gets the same close-out as End Hitch — the
      // wait it recorded is a logged spot experience like any other.
      finalizeJourney({ share: true });
    });
  };

  // Boarded: departure time = now, wait is frozen (pause-aware), ride details are
  // captured; submission is deferred to Finish Ride (destination not known yet).
  journeyFlow.gotRide = function (details) {
    const j = journeyStore.get(); if (!j || (j.state !== "waiting")) return;
    // The wait paid off. wait_min here is the real thing people want to know
    // about a spot, and it is measured rather than remembered after the fact.
    hmTrack("journey_got_ride", Object.assign({
      wait_min: waitMinutes(j),
      leg: j.legIndex || 0,
    }, cohortProps(j)));
    j.gotRideMs = Date.now();
    j.finalWaitMs = journeyStore.currentWaitMs(j, j.gotRideMs);
    j.details = details; // {rating, vehicle_kind, signal:[...], comment}
    j.state = "in-ride";
    journeyUI.render(journeyStore.set(j));
  };

  // Capture the destination, submit the ride, then hand off to whatsNext.
  // GPS is tried first (up to 3 attempts); PERMISSION_DENIED or exhausted retries
  // fall back to a manual pin so Finish is never a dead end.
  journeyFlow.finish = function () {
    const j = journeyStore.get(); if (!j || j.state !== "in-ride") return;
    // A pin picker is already open (e.g. Finish tapped again) — don't re-run GPS / stack.
    if (journeyUI._picking) return;
    // Capture arrival time NOW, before GPS fix or manual-pin delay can inflate it.
    // The backend asserts arrival > departure; stamping here rather than at submit
    // prevents same-minute rides yielding arrival == departure → 400 → stuck retry.
    const finishMs = Date.now();
    // Confirm the drop-off location FIRST, then ask the would-ride-again question, then
    // submit. Re-read the journey so any details just added via the nudge are captured.
    // finishMs was stamped above, so the extra prompt delay never inflates arrival time.
    const proceedToGate = function () {
      const jj = journeyStore.get(); if (!jj) return;
      // Step 2 (after the location is confirmed): the forced would-ride-again answer,
      // then the actual ~5 s Nostr submit.
      const askAndSubmit = function (dest) {
        journeyUI.wouldRideAgainSheet(function (wouldRideAgain) {
          jj.wouldRideAgain = wouldRideAgain;
          journeyStore.set(jj);
          journeyUI.setFinishBusy(true); // Nostr publish takes ~5 s
          completeFinish(jj, dest, finishMs);
        });
      };
      // Step 1: confirm the drop-off on the map. ALWAYS asked, on every leg including the
      // last one before End Hitch. A silent GPS fix logged the ride wherever the user
      // happened to be when they pressed Finish — often a café hours after arriving — and
      // nothing downstream could tell that apart from a real drop-off. The picker opens
      // instantly and locates in the background, so Finish never blocks on GPS.
      journeyUI.pinConfirm({
        title: T("Where did you get out?"),
        hint: T("Drag the pin or tap the map, then confirm."),
        confirmLabel: T("Confirm Drop-off"),
        seed: null,
        color: "orange",
        autoLocate: true,
        myLocation: true,
        // Same outcome vocabulary as the start-bar's journey_start_picker (B358's own
        // flagged next step: this picker was the other autoLocate:true pinConfirm call
        // site with no outcome tracking at all, leaving auto-location-failure rate on
        // arrival completely invisible).
        onOutcome: function (outcome, details) {
          hmTrack("journey_finish_picker", Object.assign({ outcome: outcome }, details));
        },
        onConfirm: askAndSubmit,
        // Aborting the picker must not discard the journey: stay in-ride with the button
        // released so Finish can be pressed again.
        onCancel: function () { journeyUI.setFinishBusy(false); },
      });
    };
    // Nudge to enrich the log before saving — but only when details are incomplete.
    // "Add details" saves onto j.details then proceeds; "Skip" proceeds as-is.
    const score = demographicScores(j.details || {});
    if (score.pct >= 100) { proceedToGate(); return; }
    journeyUI.finishNudge(
      score.pct,
      j.details || {},
      function (fields) {
        const cur = journeyStore.get(); if (cur) { cur.details = Object.assign({}, cur.details, fields); journeyStore.set(cur); }
        proceedToGate();
      },
      proceedToGate
    );
  };

  // After a ride is saved, ask whether to start another leg or call it a day.
  // `dropoff` is now a point the user confirmed on the map at Finish, not a silent GPS
  // fix — so waiting there needs no second picker. Only actually moving does.
  journeyFlow.whatsNext = function (dropoff) {
    // Clear the in-ride dock, chip, pickup pin, and tick interval so they don't
    // show through behind the dialog. State remains in-ride in the store until
    // nextRide (which calls render) or end (which calls teardown again harmlessly).
    journeyUI.teardown();
    journeyUI.dialog({
      title: T("What's next?"),
      body: T("Ride saved — dropped off here. Waiting for another ride?"),
      actions: [
        { label: T("Next ride from here"), cls: "inr-go", onClick: () => journeyFlow.nextRide(dropoff) },
        {
          label: T("Wait somewhere else"),
          cls: "inr-ghost",
          // Dropped at a motorway exit and walking to a better on-ramp: the walked-to
          // spot is the one worth logging, so this must stay reachable.
          onClick: () => journeyUI.pinConfirm({
            title: T("Where are you waiting?"),
            hint: T("Drag the pin or tap the map, then confirm."),
            confirmLabel: T("Confirm"),
            seed: dropoff,
            color: "green",
            // The confirmed drop-off is a better default here than a fresh fix.
            autoLocate: false,
            myLocation: true,
            // autoLocate is off here (seeded from the just-confirmed drop-off instead), so
            // auto-location-* outcomes never fire -- confirmed/cancelled/location-button-*
            // are the only ones possible. Tracked anyway for the same reason as the other
            // pinConfirm call sites: abandonment here (cancelled) is otherwise invisible.
            onOutcome: function (outcome, details) {
              hmTrack("journey_wait_picker", Object.assign({ outcome: outcome }, details));
            },
            onConfirm: journeyFlow.nextRide,
            // Return to this dialog, or the user is stranded with no way to End Hitch.
            onCancel: () => journeyFlow.whatsNext(dropoff),
          }),
        },
        { label: T("End Hitch"), cls: "inr-grey", onClick: () => journeyFlow.end() },
      ],
    });
  };

  // End the journey: wipe stored state, remove all journey chrome, and close it out with
  // the success overlay for the last ride logged (plus a trip if there were several).
  journeyFlow.end = function () { finalizeJourney({ share: true }); };

  // Same close-out without the overlay, for discarding a journey left over from more than
  // a day ago: whatever it logged still deserves its trip, but a share card for a ride
  // from another day is not a confirmation of anything the user just did.
  journeyFlow.discard = function () { finalizeJourney({ share: false }); };

  // New leg: drop-off is the DEFAULT waiting location but the user can move it
  // (dropped at an exit, walks to a better spot). Fresh timers; pickup = confirmed pt.
  // Accepts a Leaflet LatLng or {lat, lon} — see toLatLon. Called with the confirmed
  // drop-off ("Next ride from here") or a pinConfirm result ("Wait somewhere else").
  journeyFlow.nextRide = function (latlng) {
    const p = toLatLon(latlng);
    const prev = journeyStore.get();
    const j = journeyStore.set({
      state: "waiting", pickup: { lat: p.lat, lon: p.lon },
      waitAccumMs: 0, waitSegmentStartMs: Date.now(),
      gotRideMs: null, finalWaitMs: null, details: null,
      legIndex: (prev && prev.legIndex || 0) + 1,
      coHitchhikers: (prev && prev.coHitchhikers) || [],
      // Same trip, same plan: later legs keep the planner tag (and the after-trip ask still fires at the end).
      plan: (prev && prev.plan) || "none",
      pd: (prev && prev.pd) || "na",
      planRoute: (prev && prev.planRoute) || null,
    });
    // Continuing a multi-leg trip rather than stopping. journey_started does not
    // fire for these, so the leg counter is the only way to see them.
    // #1689: how far this leg's waiting spot is from the planned stops (buckets only), planned journeys only.
    const legProps = { leg: j.legIndex };
    if (j.plan && j.plan !== "none") legProps.lpd = planToRoadTag(p).pd;
    hmTrack("journey_next_leg", legProps);
    journeyUI.render(j);
  };

  // ── journeyUI ────────────────────────────────────────────────────────────────
  // Renders a scrim + bottom card mirroring .location-selection-ui.
  // Returns a close handle { close() } so callers can dismiss programmatically.
  const journeyUI = {
    _openDialog: null,   // guard: only one dialog open at a time (see Task-3 note)
    _picking: false,     // guard: a pin picker (pinConfirm) is open — don't stack another
    _setPin: null,       // while picking: (latlng) => reposition the destination pin (long-press)
    _tickInterval: null, // 1-s live-timer interval; at most one running at a time
    _dockEl: null,       // the persistent docked action bar
    _chipEl: null,       // the status chip above the dock
    _finishBtn: null,    // the Finish Ride button (for setFinishBusy)
    _trail: null,        // RouteTrail handle (in-ride, local only)
    _pickupPin: null,    // Leaflet marker at the pickup location (in-ride state)

    // Remove all journey chrome and stop the live timer.
    teardown() {
      if (journeyUI._tickInterval) {
        clearInterval(journeyUI._tickInterval);
        journeyUI._tickInterval = null;
      }
      [journeyUI._dockEl, journeyUI._chipEl].forEach((el) => {
        if (el && el.parentNode) el.parentNode.removeChild(el);
      });
      journeyUI._dockEl = null;
      journeyUI._firstWaitEl = null;
      journeyUI._chipEl = null;
      // Remove the pickup pin placed during the in-ride state.
      if (journeyUI._pickupPin && window.map) {
        window.map.removeLayer(journeyUI._pickupPin);
      }
      journeyUI._pickupPin = null;
      if (journeyUI._trail) journeyUI._trail.stop(true); // keep points across re-renders
      journeyUI._trail = null;
      journeyUI._finishBtn = null;
      document.body.classList.remove("inride-active");
    },

    // Single entry point for all journey-state rendering.
    // Always tears down first so re-renders (state changes, reloads) start clean.
    render(j) {
      journeyUI.teardown();
      // Trail points are wiped as soon as the journey is not in-ride (finish/cancel/give up).
      if ((!j || j.state !== "in-ride") && window.RouteTrail) window.RouteTrail.clear(window.localStorage);
      if (!j) return;

      // Mark the body so CSS lifts the whole bottom-right control stack (locate, mode
      // switcher, zoom) above the dock + chip — the stock controls keep their normal
      // layout (no cover-flow takeover), just shifted up so +/- clear the buttons.
      document.body.classList.add("inride-active");

      switch (j.state) {
        case "waiting":
          journeyUI._renderWaiting(j);
          break;
        case "paused":
          journeyUI._renderPaused(j);
          break;
        case "in-ride":
          journeyUI._renderInRide(j);
          break;
        default:
          console.log("[inride] render: unknown state", j.state);
      }

      // Every state built its dock/chip above; seal both so taps on their buttons
      // never fall through to the map and open the spot underneath.
      sealTaps(journeyUI._dockEl);
      sealTaps(journeyUI._chipEl);
    },

    // Build the waiting dock bar + live-timer chip.
    _renderWaiting(j) {
      // ── Status chip ────────────────────────────────────────────────────────
      // Chip value derives from stored timestamps via currentWaitMs — never a
      // free-running counter — so reloads and pauses both stay exact.
      const chip = document.createElement("div");
      chip.className = "inr-chip inr-chip--wait";

      const dot = document.createElement("span");
      dot.className = "inr-chip__dot";
      chip.appendChild(dot);

      const label = document.createElement("span");
      label.className = "inr-chip__label";
      label.textContent = T("Waiting · {time}", { time: fmtHMS(journeyStore.currentWaitMs(j, Date.now())) });
      chip.appendChild(label);

      // Pause pill: wired defensively — journeyFlow.pause is implemented in Task 6;
      // tapping is a no-op until that task lands.
      const pauseBtn = document.createElement("button");
      pauseBtn.className = "inr-pausepill";
      pauseBtn.innerHTML = '<i class="fa-solid fa-pause"></i> ' + T("Pause");
      pauseBtn.addEventListener("click", function () {
        journeyFlow.pause && journeyFlow.pause();
      });
      chip.appendChild(pauseBtn);

      // waiting-sign-v1: a "Sign" pill that opens the full-screen destination sign (the one the route planner
      // has). Waiting is when a driver can actually read it. Control arm is counted but sees nothing.
      if (window.hmOpenSign) {
        const signArm = (window.hmVariant || function (_n, v) { return v[0]; })("waiting-sign-v1", ["control", "sign"]);
        if (!window._wsShown) { window._wsShown = true; hmTrack("waiting_sign_shown", { variant: signArm }); }
        if (signArm === "sign") {
          const signBtn = document.createElement("button");
          signBtn.className = "inr-pausepill";
          signBtn.innerHTML = '<i class="fa-solid fa-sign-hanging"></i> ' + T("Sign");
          signBtn.addEventListener("click", function () {
            hmTrack("waiting_sign_tapped", {});
            window.hmOpenSign("waiting");
          });
          chip.appendChild(signBtn);
        }
      }

      document.body.appendChild(chip);
      journeyUI._chipEl = chip;

      // 1-second tick: re-reads authoritative stored timestamps each tick so the
      // display stays correct across tab switches, device sleep, and future pauses.
      journeyUI._tickInterval = setInterval(function () {
        const cur = journeyStore.get();
        label.textContent = T("Waiting · {time}", { time: fmtHMS(journeyStore.currentWaitMs(cur, Date.now())) });
      }, 1000);

      // ── Docked action bar (button row + a small grey Cancel beneath) ─────────
      const dock = document.createElement("div");
      dock.className = "inr-dock inr-dock--stack";

      const row = document.createElement("div");
      row.className = "inr-dock-row";

      // Give Up (red) — logs a rated spot experience for the wait.
      const giveUpBtn = document.createElement("button");
      giveUpBtn.className = "inr-big inr-big--red";
      giveUpBtn.innerHTML = '<i class="fa-solid fa-flag"></i> ' + T("Give Up");
      giveUpBtn.addEventListener("click", function () {
        journeyFlow.giveUp && journeyFlow.giveUp();
      });
      row.appendChild(giveUpBtn);

      // Got a Ride! (green) — opens the ride-details sheet; sheet's Ride On! calls gotRide.
      const gotRideBtn = document.createElement("button");
      gotRideBtn.className = "inr-big inr-big--green";
      gotRideBtn.innerHTML = '<i class="fa-solid fa-thumbs-up"></i> ' + T("Got a Ride!");
      gotRideBtn.addEventListener("click", function () {
        hmTrack("journey_got_ride_tapped", cohortProps(journeyStore.get()));
        // Open the slim sheet to capture rating/details; gotRide is called on Ride On!.
        journeyUI.rideDetailsSheet(function (details) {
          journeyFlow.gotRide(details);
        });
      });
      row.appendChild(gotRideBtn);
      dock.appendChild(row);
      dock.appendChild(journeyUI._cancelButton());

      document.body.appendChild(dock);
      journeyUI._dockEl = dock;

      // Show grey pickup pin so the user sees their waiting spot on the map.
      // Also drawn in paused and in-ride so the boarding spot is always visible.
      journeyUI._addPickupPin(j);

      // One line of the nearest spot's own logged history, tappable to open it.
      journeyUI._renderWaitingContext(j);
      journeyUI._scheduleFirstWaitRow(j);
    },

    // #651: first journey only, once 5 min have been waited — a row pointing at
    // other people (Matrix chat, or the first-timer stories on the wiki). Three
    // sticky arms; "none" is the control. Existing strings only, no new advice.
    _scheduleFirstWaitRow(j) {
      try {
        clearTimeout(journeyUI._firstWaitTimer);
        if (!j || !j.firstJourney || j.state !== "waiting") return;
        const arm = (window.hmVariant || function (_n, v) { return v[0]; })(
          "first_wait_people", ["none", "chat", "stories"]
        );
        if (arm === "none") return;
        const elapsed = (j.waitAccumMs || 0) + (Date.now() - (j.waitSegmentStartMs || Date.now()));
        const segment = j.waitSegmentStartMs;
        journeyUI._firstWaitTimer = setTimeout(function () {
          const cur = journeyStore.get();
          if (!cur || cur.state !== "waiting" || cur.waitSegmentStartMs !== segment || !journeyUI._dockEl) return;
          if (journeyUI._firstWaitEl) return;
          const row = journeyUI._buildFirstWaitRow(arm);
          journeyUI._dockEl.insertBefore(row, journeyUI._dockEl.firstChild);
          journeyUI._firstWaitEl = row;
          hmTrack("first_wait_people_shown", { arm: arm });
        }, Math.max(0, 300000 - elapsed));
      } catch (e) { /* never let the row break the waiting dock */ }
    },

    // Pure DOM builder, exercised by tests.
    _buildFirstWaitRow(arm) {
      const row = document.createElement("div");
      row.className = "inr-waitctx inr-firstwait";
      const a = document.createElement("a");
      a.target = "_blank";
      a.rel = "noopener";
      if (arm === "chat") {
        a.href = "https://matrix.to/#/#hitchhiking:hitchhiking.org";
        a.textContent = "Matrix";
        a.setAttribute("data-chat-place", "journey_waiting_first");
        const parts = T("Or come straight to our {link} — that is where the community talks.", { link: "{link}" }).split("{link}");
        row.appendChild(document.createTextNode(parts[0] || ""));
        row.appendChild(a);
        row.appendChild(document.createTextNode(parts[1] || ""));
      } else {
        a.href = "https://hitchwiki.org/en/First_time_hitchhiking?ref=maps-firstwait";
        a.textContent = T("First time hitchhiking");
        row.appendChild(a);
      }
      a.addEventListener("click", function () { hmTrack("first_wait_people_clicked", { arm: arm }); });
      return row;
    },

    // Round red "cancel" button (white × in a red circle) centered beneath the dock —
    // discards the journey (confirmed) for a mistaken start, without logging anything.
    _cancelButton() {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "inr-cancel";
      btn.setAttribute("aria-label", T("Cancel journey"));
      btn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
      btn.addEventListener("click", function () { journeyFlow.cancel(); });
      return btn;
    },

    // Build the paused dock bar + frozen chip (mirrors waiting but timer is frozen
    // and Got a Ride! is disabled — resume first before claiming a ride).
    _renderPaused(j) {
      // ── Status chip (FROZEN — no tick interval while paused) ────────────────
      // Shows the banked accumulator only; the null segment contributes zero.
      const chip = document.createElement("div");
      chip.className = "inr-chip inr-chip--paused";

      const dot = document.createElement("span");
      dot.className = "inr-chip__dot";
      chip.appendChild(dot);

      const label = document.createElement("span");
      label.className = "inr-chip__label";
      // waitSegmentStartMs is null so currentWaitMs equals waitAccumMs — display is frozen.
      label.textContent = T("Paused · waited {time}", { time: fmtHMS(journeyStore.currentWaitMs(j, Date.now())) });
      chip.appendChild(label);

      // Resume pill: restarts the wait segment from now.
      const resumeBtn = document.createElement("button");
      resumeBtn.className = "inr-pausepill";
      resumeBtn.innerHTML = '<i class="fa-solid fa-play"></i> ' + T("Resume");
      resumeBtn.addEventListener("click", function () {
        journeyFlow.resume();
      });
      chip.appendChild(resumeBtn);

      document.body.appendChild(chip);
      journeyUI._chipEl = chip;

      // ── Docked action bar (button row + a small grey Cancel beneath) ─────────
      const dock = document.createElement("div");
      dock.className = "inr-dock inr-dock--stack";

      const row = document.createElement("div");
      row.className = "inr-dock-row";

      // Give Up (red) — active even while paused.
      const giveUpBtn = document.createElement("button");
      giveUpBtn.className = "inr-big inr-big--red";
      giveUpBtn.innerHTML = '<i class="fa-solid fa-flag"></i> ' + T("Give Up");
      giveUpBtn.addEventListener("click", function () {
        journeyFlow.giveUp && journeyFlow.giveUp();
      });
      row.appendChild(giveUpBtn);

      // Got a Ride! — active while paused too (EXP-013's cancel-dialog "Got a
      // ride" branch already resumes-then-gotRide for exactly this case; this
      // button used to be the one place in the whole flow where that same
      // outcome was unreachable in one tap). Resuming first means the wait
      // this leg reports is measured up to now, not silently frozen at the
      // pause point — the same reasoning gotRide's own wait_min already
      // relies on elsewhere.
      const gotRideBtn = document.createElement("button");
      gotRideBtn.className = "inr-big inr-big--green";
      gotRideBtn.innerHTML = '<i class="fa-solid fa-thumbs-up"></i> ' + T("Got a Ride!");
      gotRideBtn.addEventListener("click", function () {
        hmTrack("journey_got_ride_tapped", cohortProps(journeyStore.get()));
        journeyFlow.resume();
        journeyUI.rideDetailsSheet(function (details) {
          journeyFlow.gotRide(details);
        });
      });
      row.appendChild(gotRideBtn);
      dock.appendChild(row);
      dock.appendChild(journeyUI._cancelButton());

      document.body.appendChild(dock);
      journeyUI._dockEl = dock;

      // Grey pickup pin — redrawn in waiting/paused/in-ride so the boarding spot
      // stays visible in all live journey states.
      journeyUI._addPickupPin(j);
    },

    // Build the in-ride dock bar + elapsed-time chip + grey pickup pin.
    _renderInRide(j) {
      // ── Status chip: live elapsed time since boarding ──────────────────────
      // Counts up from gotRideMs (not the wait timer); a 1-s tick re-reads the
      // stored timestamp so backgrounded tabs stay accurate after resume.
      const chip = document.createElement("div");
      chip.className = "inr-chip inr-chip--inride";

      const dot = document.createElement("span");
      dot.className = "inr-chip__dot";
      chip.appendChild(dot);

      const label = document.createElement("span");
      label.className = "inr-chip__label";
      label.textContent = T("In a ride · {time}", { time: fmtHMS(Date.now() - j.gotRideMs) });
      chip.appendChild(label);

      document.body.appendChild(chip);
      journeyUI._chipEl = chip;

      journeyUI._tickInterval = setInterval(function () {
        const cur = journeyStore.get();
        if (cur && cur.gotRideMs) {
          label.textContent = T("In a ride · {time}", { time: fmtHMS(Date.now() - cur.gotRideMs) });
        }
      }, 1000);

      // ── Grey pickup pin: marks the boarding spot while in-ride ────────────
      // Factored into _addPickupPin (also called from waiting/paused) so the pin
      // is always visible regardless of which live state the journey is in.
      journeyUI._addPickupPin(j);

      // Local-only live trail (maps#471); no-op unless location is already granted.
      if (window.RouteTrail && window.map && !journeyUI._trail) {
        journeyUI._trail = window.RouteTrail.start({
          L: window.L, map: window.map, geo: navigator.geolocation,
          permissions: navigator.permissions, storage: window.localStorage,
        });
      }

      // ── Docked action bar: Finish Ride button + round red Cancel beneath ────
      // Stacked layout (like waiting/paused) so the round red Cancel × can sit
      // centered beneath the action row — the escape hatch stays available all the
      // way through Finish, so a journey can always be discarded without logging.
      const dock = document.createElement("div");
      dock.className = "inr-dock inr-dock--stack";

      const row = document.createElement("div");
      row.className = "inr-dock-row";

      // Orange (#ff6b35) signals a transitional/completion action — distinct from
      // the permanent red "Give Up" or confirming green "Got a Ride!".
      const finishBtn = document.createElement("button");
      finishBtn.className = "inr-big";
      finishBtn.style.background = "#ff6b35";
      finishBtn.innerHTML = '<i class="fa-solid fa-flag-checkered"></i> ' + T("Finish Ride");
      finishBtn.addEventListener("click", function () {
        journeyFlow.finish && journeyFlow.finish();
      });
      row.appendChild(finishBtn);
      journeyUI._finishBtn = finishBtn;

      // Demographic entry during the ride: ONE chip that both shows the combined
      // completeness and opens the details sheet. Save merges onto j.details (submitted
      // at Finish). Sits on its own line above Finish in the stacked dock.
      const demoRow = document.createElement("div");
      demoRow.className = "inr-demo-row";
      const s = demographicScores(j.details || {});
      // Fill-bar chip: a blue fill on a black bar tracks completeness; the whole chip
      // is the tap target that opens the details sheet.
      const addBtn = document.createElement("button");
      addBtn.type = "button"; addBtn.className = "inr-demo-add";
      const addFill = document.createElement("span");
      addFill.className = "inr-demo-add__fill"; addFill.style.width = s.pct + "%";
      const addLabel = document.createElement("span");
      addLabel.className = "inr-demo-add__label";
      addLabel.innerHTML = s.pct >= 100
        ? '<i class="fa-solid fa-check"></i> ' + T("Details complete")
        : '<i class="fa-solid fa-plus"></i> ' + T("Add details · {pct}%", { pct: s.pct });
      addBtn.appendChild(addFill); addBtn.appendChild(addLabel);
      addBtn.addEventListener("click", function () {
        journeyUI.detailsSheet(j.details || {}, function (fields) {
          const cur = journeyStore.get(); if (!cur) return;
          cur.details = Object.assign({}, cur.details, fields);
          journeyStore.set(cur);
          journeyUI.render(cur); // re-render so the chip updates
        });
      });
      demoRow.appendChild(addBtn);
      // ── #496 (driver-answer-dock-v1, ask arm only): a row meant to be HANDED to
      // the driver mid-ride — the first surface where a driver states their own
      // reason instead of a hitchhiker attributing one. Reuses the pickup sheet's
      // seven standard ReasonToPickUp codes and their shipped labels verbatim (no
      // new content); the tap is recorded under driver_answer_* events only, never
      // pooled with the hitchhiker-attributed driver_reason_* series, and does not
      // alter the ride record — attribution vs first-party stays distinguishable.
      const driverAnswerArm = (window.hmVariant || function (_n, v) { return v[0]; })(
        "driver-answer-dock-v1", ["ask"]
      ); // 100% ask since 2026-10-19: 33 taps / 47 shows (70%), top reason 39% (<60% kill/concentration rule)
      if (driverAnswerArm === "ask") {
        const driverRow = document.createElement("div");
        driverRow.className = "inr-driver-row";
        const driverLabel = document.createElement("div");
        driverLabel.className = "inr-driver-row__label";
        // The pickup sheet's question flipped into the second person, prefixed so the
        // hitchhiker knows the row is not theirs to answer.
        driverLabel.textContent = T("For the driver — what made you stop? (optional)");
        driverRow.appendChild(driverLabel);
        const driverChipsEl = document.createElement("div");
        driverChipsEl.className = "inr-chips";
        [
          { code: "was_hitchhiker", label: "🎒 " + T("Hitchhiked before") },
          { code: "hospitality_norm", label: "🫶 " + T("Likes helping strangers") },
          { code: "social_exchange", label: "💬 " + T("Wanted company") },
          { code: "curiosity", label: "❓ " + T("Curious") },
          { code: "wanted_driver", label: "🚗 " + T("Wanted help driving / navigating") },
          { code: "elevated_mood", label: "😊 " + T("In a good mood / feeling generous") },
          { code: "sympathy", label: "🤝 " + T("Felt sorry for me") },
        ].forEach(function (opt) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "inr-optchip";
          chip.textContent = opt.label;
          chip.setAttribute("data-code", opt.code);
          chip.addEventListener("click", function () {
            // Single-select, may un-tap to take it back; a re-tap of the same chip
            // is a correction, not a second answer.
            const on = chip.classList.toggle("inr-optchip--on");
            driverChipsEl.querySelectorAll(".inr-optchip").forEach(function (c) {
              if (c !== chip) c.classList.remove("inr-optchip--on");
            });
            if (on) hmTrack("driver_answer_tapped", { reason: opt.code });
            // After an answer, offer the existing driver pledge once (never if already made).
            if (on && !driverChipsEl.querySelector(".inr-pledge-after")) {
              try { if (localStorage.getItem("hmDriverPledgeMade")) return; } catch (e) { return; }
              const pb = document.createElement("button");
              pb.type = "button";
              pb.className = "inr-optchip inr-pledge-after";
              pb.textContent = T("I'll stop for a hitchhiker when I'm driving");
              hmTrack("driver_pledge_shown", { surface: "in_ride_driver" });
              pb.addEventListener("click", function () {
                try {
                  localStorage.setItem("hmDriverPledgeMade", "1");
                  localStorage.setItem("hmDriverPledgedAt", String(Date.now()));
                  localStorage.setItem("hmDriverPledgeSurface", "in_ride_driver");
                } catch (e) {}
                hmTrack("driver_pledge_clicked", { surface: "in_ride_driver" });
                pb.remove();
              });
              driverChipsEl.appendChild(pb);
            }
          });
          driverChipsEl.appendChild(chip);
        });
        driverRow.appendChild(driverChipsEl);
        dock.appendChild(driverRow);
        // Exposure once per journey, not per dock re-render (render() re-runs on
        // every store change); the flag lives on the journey record itself.
        if (!j.driverAnswerShown) {
          const cur = journeyStore.get();
          if (cur) {
            cur.driverAnswerShown = true;
            journeyStore.set(cur);
          }
          hmTrack("driver_answer_row_shown", { arm: driverAnswerArm });
        }
      }
      // ── #492 slice 2 (in-ride-dock-share-v1): surface the existing "send my
      // spot" link (#462, /spot/<lat>_<lon>) as a dock row, so a driver sitting
      // next to the hitchhiker has something concrete to tap mid-ride. No new
      // asset, no new content — just an existing shareable page moved into an
      // existing surface. Own click handler because sealTaps(dock) stops the
      // tap from ever reaching base.html's delegated .share-btn listener.
      const shareArm = (window.hmVariant || function (_n, v) { return v[0]; })(
        "in-ride-dock-share-v1", ["control", "share"]
      );
      if (shareArm === "share" && j.pickup) {
        const shareRow = document.createElement("div");
        shareRow.className = "inr-share-row";
        const shareBtn = document.createElement("button");
        shareBtn.type = "button";
        shareBtn.className = "inr-share-btn";
        shareBtn.innerHTML = '<i class="fa-solid fa-share-nodes"></i> ' + T("Send this spot");
        shareBtn.addEventListener("click", function () {
          const path = "/spot/" + j.pickup.lat.toFixed(5) + "_" + j.pickup.lon.toFixed(5);
          const url = new URL(path, window.location.origin);
          // Same ?ref=share-<context> convention as base.html's tagShareUrl (#494),
          // written by hand here since that delegated handler never sees this tap.
          url.searchParams.set("ref", "share-journey-spot");
          hmTrack("journey_spot_share_tapped", { arm: shareArm });
          const finish = function (method) {
            hmTrack("journey_spot_shared", { arm: shareArm, method: method });
          };
          const fallbackCopy = function () {
            (navigator.clipboard ? navigator.clipboard.writeText(url.toString()) : Promise.reject())
              .then(function () { finish("clipboard"); })
              .catch(function () { window.prompt(T("Copy this link:"), url.toString()); finish("prompt"); });
          };
          if (navigator.share) {
            navigator.share({ title: T("My hitchhiking spot"), url: url.toString() })
              .then(function () { finish("native"); })
              .catch(function (err) { if (!err || err.name !== "AbortError") fallbackCopy(); });
          } else {
            fallbackCopy();
          }
        });
        shareRow.appendChild(shareBtn);
        dock.appendChild(shareRow);
        // Exposure once per journey, not per dock re-render — same pattern as
        // driverAnswerShown above.
        if (!j.journeySpotShareShown) {
          const cur = journeyStore.get();
          if (cur) {
            cur.journeySpotShareShown = true;
            journeyStore.set(cur);
          }
          hmTrack("journey_spot_share_row_shown", { arm: shareArm });
        }
      }
      // ── #305 slice 1 (EXP-817): "Tell someone you're on your way". Control arm of
      // in-ride-dock-share-v1 only, so that test's share arm stays clean. Opens the phone's
      // share sheet with the existing /spot link; the user writes the message. No plate,
      // no live location, nothing stored, no text authored by us.
      if (shareArm === "control" && j.pickup) {
        const pingRow = document.createElement("div");
        pingRow.className = "inr-share-row";
        const pingBtn = document.createElement("button");
        pingBtn.type = "button";
        pingBtn.className = "inr-share-btn";
        pingBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> ' + T("Tell someone you're on your way");
        pingBtn.addEventListener("click", function () {
          const url = new URL("/spot/" + j.pickup.lat.toFixed(5) + "_" + j.pickup.lon.toFixed(5), window.location.origin);
          url.searchParams.set("ref", "share-safety-ping");
          hmTrack("safety_ping_tapped", {});
          const copy = function () {
            (navigator.clipboard ? navigator.clipboard.writeText(url.toString()) : Promise.reject())
              .catch(function () { window.prompt(T("Copy this link:"), url.toString()); });
          };
          if (navigator.share) {
            navigator.share({ url: url.toString() }).catch(function (err) { if (!err || err.name !== "AbortError") copy(); });
          } else {
            copy();
          }
        });
        pingRow.appendChild(pingBtn);
        // maps#471: recommend the phone's own live-location sharing, but rarely. Why: we never
        // track or store location ourselves; the OS feature is the safer tool, and a tip shown
        // on every ride turns into wallpaper. One line, at most once per 30 days per device.
        let tipDue = false;
        try {
          const last = Number(localStorage.getItem("hmLiveShareTipAt") || 0);
          tipDue = Date.now() - last > 30 * 24 * 3600 * 1000;
        } catch (e) { /* storage blocked: skip the tip */ }
        if (tipDue || j.liveShareTipShown) {
          const tip = document.createElement("div");
          tip.className = "inr-share-tip";
          tip.textContent = T("Tip: your phone's own live location sharing (Google Maps, Apple Maps, WhatsApp) lets family follow your route.");
          pingRow.appendChild(tip);
          if (!j.liveShareTipShown) {
            try { localStorage.setItem("hmLiveShareTipAt", String(Date.now())); } catch (e) { /* ignore */ }
            const cur2 = journeyStore.get();
            if (cur2) {
              cur2.liveShareTipShown = true;
              journeyStore.set(cur2);
            }
            hmTrack("live_share_tip_shown", {});
          }
        }
        dock.appendChild(pingRow);
        if (!j.safetyPingShown) {
          const cur = journeyStore.get();
          if (cur) {
            cur.safetyPingShown = true;
            journeyStore.set(cur);
          }
          hmTrack("safety_ping_shown", {});
        }
      }
      // Insert ABOVE the Finish row (DOM order = top→bottom in the stacked dock).
      // Placed below, it wrapped onto the bottom edge and hid behind the nav / OSM credits.
      dock.appendChild(demoRow);
      dock.appendChild(row);
      // Round red Cancel × beneath the Finish button — same escape hatch as
      // waiting/paused, so the journey can be discarded at any point.
      dock.appendChild(journeyUI._cancelButton());

      document.body.appendChild(dock);
      journeyUI._dockEl = dock;

      // Lift the timer chip clear of the WHOLE dock. The chip is a separately
      // positioned fixed pill; the in-ride dock's height is not constant (the
      // "Add details" label wraps on narrow screens, button metrics differ), so a
      // fixed CSS offset (the old +124px) kept landing the chip on top of the
      // Add-details bar and the Finish button. Derive the chip's bottom from the
      // dock's actual rendered box after layout so it always clears it. rAF: the
      // dock must be laid out before getBoundingClientRect returns its height.
      requestAnimationFrame(function () {
        if (!journeyUI._chipEl || !journeyUI._dockEl) return; // torn down meanwhile
        const dockBottom = parseFloat(getComputedStyle(dock).bottom) || 0;
        chip.style.bottom = dockBottom + dock.getBoundingClientRect().height + 10 + "px";
      });
    },

    // Place (or replace) the grey pickup pin on the map.
    // Called from all three journey states so the boarding spot is always visible —
    // teardown() removes it between state transitions so pins don't stack.
    _addPickupPin(j) {
      if (window.L && window.map && j.pickup) {
        const greyIcon = L.icon({
          iconUrl: "/static/markers/marker-icon-2x-grey.png",
          shadowUrl: "/static/markers/marker-shadow.png",
          iconSize: [25, 41], iconAnchor: [12, 41],
          popupAnchor: [1, -34], shadowSize: [41, 41],
        });
        journeyUI._pickupPin = L.marker([j.pickup.lat, j.pickup.lon], { icon: greyIcon })
          .addTo(window.map);
      }
    },

    // One line of the nearest spot's OWN logged history, for the waiting dock:
    // "~25 min typical wait · 14 rides logged · last hitched 6d ago". Pure so the
    // test harness can exercise it without a DOM. Reformatted user-entered facts
    // only — no new prose, no advice, no cross-spot comparison. Returns null when
    // the spot is too thin (<3 rides) or nothing useful is known.
    _spotContextLine(spot, rides, nowMs) {
      const list = Array.isArray(rides) ? rides : [];
      if (list.length < 3) return null;
      const parts = [];
      const wait = spot && spot.wait;
      if (typeof wait === "number" && isFinite(wait) && wait > 0) {
        parts.push(T("~{min} min typical wait", { min: Math.round(wait) }));
      }
      parts.push(T("{n} rides logged", { n: list.length }));
      let lastMs = 0;
      for (const r of list) {
        const s = r && (r.ride_datetime || r.submission_time);
        const t = s ? Date.parse(s) : NaN;
        if (!isNaN(t) && t > lastMs) lastMs = t;
      }
      if (lastMs && nowMs) {
        const days = Math.floor((nowMs - lastMs) / 86400000);
        parts.push(days <= 0 ? T("last hitched today") : T("last hitched {days}d ago", { days: days }));
      }
      return parts.length >= 2 ? parts.join(" · ") : null;
    },

    // IDEAS #1338: the rider stands >200 m from any known spot, so the dock shows nothing. In the
    // sticky 50/50 arm wait-nearest-v1, offer one tappable row with the distance to the nearest
    // known spot (opens it, fits map to pin + spot). English-only label, our own data, no advice.
    _renderNearestSpot(pickup, best, bestKm) {
      try {
        const arm = (window.hmVariant || function (_n, v) { return v[0]; })("wait-nearest-v1", ["off", "on"]);
        const band = bestKm < 1 ? "lt1" : bestKm < 3 ? "1to3" : bestKm <= 15 ? "3to15" : "gt15";
        if (!best || !isFinite(bestKm)) { hmTrack("waiting_nearest_shown", { arm: arm, km: "none" }); return; }
        hmTrack("waiting_nearest_shown", { arm: arm, km: band });
        if (arm !== "on" || bestKm > 15 || !journeyUI._dockEl) return;
        const el = document.createElement("button");
        el.type = "button";
        el.className = "inr-waitctx";
        el.textContent = "Nearest spot: " + (bestKm < 10 ? bestKm.toFixed(1) : Math.round(bestKm)) + " km";
        el.addEventListener("click", function () {
          hmTrack("waiting_nearest_clicked", { km: band });
          try {
            const ll = best._latlng;
            if (window.map && ll) window.map.fitBounds(L.latLngBounds([[pickup.lat, pickup.lon], [ll.lat, ll.lng]]), { padding: [60, 60] });
            best.fire("click");
          } catch (e) { /* marker gone */ }
        });
        journeyUI._dockEl.insertBefore(el, journeyUI._dockEl.firstChild);
        journeyUI._waitCtxEl = el;
      } catch (e) { /* never break the waiting dock */ }
    },

    // Find the nearest map marker to the pickup pin; if one sits within ~200 m,
    // fetch its per-spot file and drop _spotContextLine into the dock. Always
    // emits waiting_context_shown (has_spot false when nothing is close enough),
    // so the share of waits with no nearby history becomes a measured number.
    _renderWaitingContext(j) {
      try {
        const pickup = j && j.pickup;
        if (!pickup || typeof pickup.lat !== "number" || typeof pickup.lon !== "number") return;
        const markers = (typeof window !== "undefined" && window.allMarkers) || [];
        let best = null;
        let bestKm = Infinity;
        for (const m of markers) {
          const ll = m && m._latlng;
          if (!ll) continue;
          const km = thinCoverageHaversineKm(pickup.lat, pickup.lon, ll.lat, ll.lng);
          if (km < bestKm) { bestKm = km; best = m; }
        }
        const spotId = best && best.options && best.options.spotId;
        if (!best || bestKm > 0.2 || !spotId) {
          hmTrack("waiting_context_shown", { has_spot: false, rides: 0 });
          journeyUI._renderNearestSpot(pickup, best, bestKm);
          return;
        }
        fetch("/rides/by-spot/" + encodeURIComponent(spotId) + ".json")
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (payload) {
            if (!payload) return;
            const spot = Array.isArray(payload) ? {} : (payload.spot || {});
            const rides = Array.isArray(payload) ? payload : (payload.rides || []);
            hmTrack("waiting_context_shown", { has_spot: true, rides: rides.length });
            const line = journeyUI._spotContextLine(spot, rides, Date.now());
            if (!line || !journeyUI._dockEl) return;
            const el = document.createElement("button");
            el.type = "button";
            el.className = "inr-waitctx";
            el.textContent = line;
            el.addEventListener("click", function () {
              hmTrack("waiting_context_expanded", {});
              try { best.fire("click"); } catch (e) { /* marker gone */ }
            });
            journeyUI._dockEl.insertBefore(el, journeyUI._dockEl.firstChild);
            journeyUI._waitCtxEl = el;
          })
          .catch(function () { /* offline / stale spot file — dock stays as is */ });
      } catch (e) {
        /* never let the context line break the waiting dock */
      }
    },

    // Toggle the Finish Ride button's busy state during the ~5s Nostr publish.
    // Keeps the user from double-tapping while a submission is in flight.
    setFinishBusy(busy) {
      const btn = journeyUI._finishBtn;
      if (!btn) return;
      btn.disabled = busy;
      btn.classList.toggle("inr-disabled", busy);
      btn.innerHTML = busy
        ? '<i class="fa-solid fa-spinner fa-spin"></i> ' + T("Saving…")
        : '<i class="fa-solid fa-flag-checkered"></i> ' + T("Finish Ride");
    },

    // Brief error banner above the dock; auto-removes after 5 s so stale errors
    // don't linger. In-ride state is preserved so the user can retry.
    error(msg) {
      const existing = document.getElementById("inr-error-banner");
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      const banner = document.createElement("div");
      banner.id = "inr-error-banner";
      // Sit ABOVE the dock+chip stack (chip tops out at ~var+108px) and above their
      // z-index (2002), so the message is readable and never hidden behind the
      // Finish Ride button — the original 1300 rendered it behind the dock.
      banner.style.cssText = [
        "position:fixed", "left:10px", "right:10px",
        "bottom:calc(var(--bottom-pane-h, env(safe-area-inset-bottom,0px)) + 120px)",
        "background:#b00020", "color:#fff", "border-radius:12px",
        "padding:12px 16px", "font-size:14px", "font-weight:600",
        "z-index:2003", "text-align:center",
        "box-shadow:0 3px 10px rgba(0,0,0,.25)",
      ].join(";");
      banner.textContent = msg;
      document.body.appendChild(banner);
      setTimeout(function () {
        if (banner.parentNode) banner.parentNode.removeChild(banner);
      }, 5000);
    },

    // Brief, non-blocking confirmation (distinct from error()'s red banner). Used to tell
    // the user a ride was safely queued when they're offline. Auto-removes after 4 s.
    toast(msg) {
      const t = document.createElement("div");
      t.className = "inr-toast";
      t.textContent = msg;
      document.body.appendChild(t);
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 4000);
    },

    // Same shell as toast(), but with an action button. Tapping it dismisses the toast
    // and calls onUndo immediately; letting it time out does nothing — the caller is
    // responsible for deciding whether the thing it would undo is still undoable.
    undoToast(msg, onUndo) {
      const t = document.createElement("div");
      t.className = "inr-toast inr-toast--undo";
      const label = document.createElement("span");
      label.textContent = msg;
      t.appendChild(label);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "inr-toast__undo";
      btn.textContent = T("Undo");
      btn.addEventListener("click", function () {
        if (t.parentNode) t.parentNode.removeChild(t);
        onUndo();
      });
      t.appendChild(btn);
      document.body.appendChild(t);
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, UNDO_TOAST_MS);
    },

    // Unified draggable-pin confirm step. Replaces the two near-identical pickers this
    // file used to carry (manualPin for the drop-off, setWaitingSpot for the next waiting
    // spot) — which had DIFFERENT coordinate output contracts, a mismatch that once
    // shipped destination_lon: undefined to the backend. onConfirm ALWAYS gets {lat, lon}.
    //
    // We cannot reuse setupLocationSelection() from map.js: its confirmLocationSelection()
    // writes to sessionStorage and then does window.location.href = "/ride" — a redirect
    // that would exit the in-ride flow entirely.
    //
    // opts:
    //   title, hint, confirmLabel — card copy (developer constants, not user input)
    //   seed       {lat, lon} | null — initial pin position; null → current map centre
    //   color      "orange" (drop-off) | "green" (waiting spot)
    //   autoLocate bool — request GPS in the background and snap the pin if untouched
    //   notifyAutoLocateFailure bool — explain a failed background fix instead of
    //     silently leaving the pin at the map centre
    //   trackOpen bool — fire onOutcome("opened") when the picker card renders,
    //     so an opened-then-abandoned session is measured, not inferred
    //   myLocation bool — show the "Use my location" button
    //   onConfirm(dest {lat, lon})
    //   onCancel() — optional
    //   onOutcome(name, details) — optional, aggregate analytics only
    pinConfirm(opts) {
      if (!window.L || !window.map) {
        // No map available (edge case) — never leave the Finish button spinning.
        journeyUI.setFinishBusy(false);
        return;
      }
      // Never stack two pin pickers: a second card would reuse the same button ids and
      // steal the first card's Confirm/Cancel wiring, leaving the visible buttons dead.
      if (journeyUI._picking) return;
      journeyUI._picking = true;

      const c = window.map.getCenter();
      const seed = opts.seed || { lat: c.lat, lon: c.lng };

      const marker = L.marker([seed.lat, seed.lon], {
        draggable: true,
        icon: L.icon({
          iconUrl: "/static/markers/marker-icon-2x-" + (opts.color || "orange") + ".png",
          shadowUrl: "/static/markers/marker-shadow.png",
          iconSize: [25, 41], iconAnchor: [12, 41],
          popupAnchor: [1, -34], shadowSize: [41, 41],
        }),
      }).addTo(window.map);

      // Once the user has placed the pin themselves, a late GPS fix must never move it —
      // a fix can land 20 s after the picker opens, long after they dragged the pin.
      let touched = false;
      let placement = opts.seed ? "seed" : "map-centre";
      function touch(method) { touched = true; placement = method; }
      marker.on("dragstart", function () { touch("drag"); });

      // Tapping the map also repositions the pin (same UX as the standard
      // location-selection UI in map.js).
      function onMapClick(e) { touch("map-tap"); marker.setLatLng(e.latlng); }
      window.map.on("click", onMapClick);

      // Expose a reposition hook so a long-press (routed through inrideOnEntryGesture)
      // can drop the pin too — but ONLY while this picker is open, so long-press never
      // drops a pin outside the flow.
      journeyUI._setPin = function (ll) { touch("long-press"); marker.setLatLng(ll); };

      const ui = document.createElement("div");
      ui.className = "location-selection-ui";
      ui.innerHTML = [
        "<h4>" + opts.title + "</h4>",
        "<p>" + opts.hint + "</p>",
        '<div class="lsel-actions">',
        // "Use my location" is a positive/neutral action — give it confirm styling so it
        // doesn't read as a dismiss button; only Cancel gets the muted lsel-cancel style.
        opts.myLocation ? '<button class="lsel-confirm" id="inr-pin-myloc">' + T("Use my location") + "</button>" : "",
        '<button class="lsel-confirm" id="inr-pin-confirm">' + opts.confirmLabel + "</button>",
        '<button class="lsel-cancel" id="inr-pin-cancel">' + T("Cancel") + "</button>",
        "</div>",
      ].join("");
      document.body.appendChild(ui);
      // While dropping the pin, neutralize overlay markers (e.g. Hitchwiki event
      // pins) so a stray tap on one repositions the pin instead of opening its
      // sheet and swallowing the click. See body.inr-picking rule in style.css.
      document.body.classList.add("inr-picking");

      // Geolocation permission state as it stood when the picker opened ("prompt" = the
      // browser is about to ask, "denied" = it will fail without asking). Attached to every
      // outcome after the query resolves (a few ms; "opened" fires before it, so it has no
      // perm) so failure/confirm rates can be split by whether the auto-locate request hit
      // an already-blocked permission or a first-time prompt (idea #15/#8: ~92% of tagged
      // failures are "denied", but that cannot say which of the two it was).
      let permState = "";
      let permReady = Promise.resolve();
      if (navigator.permissions && navigator.permissions.query) {
        try {
          permReady = navigator.permissions.query({ name: "geolocation" }).then(
            function (status) { permState = status.state; },
            function () { permState = "error"; }
          );
        } catch (e) { permState = "error"; }
      } else {
        permState = "unsupported";
      }

      // picker-locate-v1 (EXP-671 read, 2026-10-01): 57 of 94 auto-locate failures (61%) were
      // first-time prompts the visitor refused, not already-blocked permissions. The "explain"
      // arm does not fire the browser prompt cold when the state is "prompt"; it leaves the
      // "Use my location" button with a one-line reason so the ask follows a tap. English only
      // (the copy has no translations); other languages are "control-i18n".
      // Retired 2026-11-09 (EXP-748 null): control for everyone, variant kept so series continue.
      const locateArm = !opts.autoLocate ? "" : "control";

      // Fire the moment the picker card is on screen, before any terminal
      // outcome. The other outcomes only fire on confirm/cancel/location-result,
      // so a visitor who opens this card and then closes the tab or backgrounds
      // the PWA is otherwise invisible — inferred only as the gap between the
      // button-tap event and the picker-outcome event, which also swallows
      // people the picker never rendered for. Opt-in (trackOpen) so only the
      // start-bar picker, where that abandoned cohort is the biggest journey-
      // funnel leak (idea #138/#152), carries the extra event.
      if (opts.trackOpen) outcome("opened");

      // One geolocation request shared by the background autoLocate and the button, so
      // tapping "Use my location" mid-flight never starts a second fix.
      let fixPromise = null;
      function requestFix() {
        if (!fixPromise) {
          fixPromise = getFixWithRetry();
          // Share the picker's fix with startDistBucket: without this, a first-timer who
          // allows location inside the picker is logged dist=unknown (IDEAS #1294).
          fixPromise.then(function (fix) {
            if (fix && typeof fix.lat === "number" && typeof fix.lon === "number") {
              window.hmDeviceLatLng = window.hmDeviceLatLng || { lat: fix.lat, lon: fix.lon };
            }
          }, function () {});
          // Drop a failed fix so an explicit tap retries instead of replaying the
          // cached rejection.
          fixPromise.catch(function () { fixPromise = null; });
        }
        return fixPromise;
      }

      const locBtn = document.getElementById("inr-pin-myloc");
      function setLocating(on) {
        if (!locBtn) return;
        locBtn.disabled = on;
        locBtn.textContent = on ? T("Locating…") : T("Use my location");
      }

      function moveTo(fix) {
        marker.setLatLng([fix.lat, fix.lon]);
        window.map.setView([fix.lat, fix.lon]);
      }

      function outcome(name, details) {
        if (!opts.onOutcome) return;
        const extra = locateArm ? { variant: locateArm } : {};
        opts.onOutcome(name, permState ? Object.assign({ perm: permState }, details, extra) : Object.assign({}, details, extra));
      }

      function startAutoLocate() {
        setLocating(true);
        requestFix().then(
          function (fix) {
            setLocating(false);
            if (!touched) {
              placement = "auto-location";
              moveTo(fix);
              outcome("auto-location-used");
            } else {
              outcome("auto-location-ignored");
            }
          },
          function (err) {
            setLocating(false);
            outcome("auto-location-failed", { reason: (err && err.code) || "unknown" });
            if (opts.notifyAutoLocateFailure) {
              // Reuse the explicit-button failure guidance: the picker is usable,
              // but the visitor now knows the pin was not moved to their location.
              journeyUI.error(T("Couldn't get your location — drag the pin instead."));
            }
          }
        );
      }

      if (opts.autoLocate) {
        if (locateArm === "explain" && locBtn) {
          permReady.then(function () {
            if (permState !== "prompt") { startAutoLocate(); return; }
            const why = document.createElement("p");
            why.className = "lsel-why";
            why.textContent = T("Tap “Use my location” to drop the pin where you are — your browser will ask once.");
            locBtn.parentNode.parentNode.insertBefore(why, locBtn.parentNode);
            outcome("auto-location-skipped");
          });
        } else {
          startAutoLocate();
        }
      }

      if (locBtn) {
        locBtn.addEventListener("click", function () {
          setLocating(true);
          requestFix().then(
            function (fix) {
              setLocating(false);
              touch("location-button");
              moveTo(fix);
              outcome("location-button-used");
            },
            function (err) {
              setLocating(false);
              outcome("location-button-failed", { reason: (err && err.code) || "unknown" });
              journeyUI.error(T("Couldn't get your location — drag the pin instead."));
            }
          );
        });
      }

      function cleanup() {
        window.map.removeLayer(marker);
        window.map.off("click", onMapClick);
        document.body.classList.remove("inr-picking");
        journeyUI._picking = false;
        journeyUI._setPin = null;
        if (ui.parentNode) ui.parentNode.removeChild(ui);
      }

      document.getElementById("inr-pin-confirm").addEventListener("click", function () {
        const ll = marker.getLatLng();
        outcome("confirmed", { placement: placement });
        cleanup();
        pendingPinPlacement = placement; // IDEAS #1298: read once by journey_started
        // Normalize Leaflet's .lng → .lon so every consumer sees exactly one shape.
        opts.onConfirm(toLatLon(ll));
      });

      document.getElementById("inr-pin-cancel").addEventListener("click", function () {
        outcome("cancelled", { placement: placement });
        cleanup();
        if (opts.onCancel) opts.onCancel();
      });
    },

    // ── Slim "How was the spot?" bottom sheet ──────────────────────────────────
    // Opens over the scrim. onSave({ rating, vehicle_kind, signal:[...], comment })
    // is called when the user taps "Ride On!" (requires a rating to enable).
    // Signal codes match ride_form.html datalist: thumb / sign / ask.
    // Vehicle kind codes match KindEnum: car / truck / van.
    rideDetailsSheet(onSave) {
      // Close any already-open dialog so we can't stack overlays.
      if (journeyUI._openDialog) journeyUI._openDialog.close();

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";

      const sheet = document.createElement("div");
      sheet.className = "inr-sheet";

      // Drag handle visual cue
      const grab = document.createElement("div");
      grab.className = "inr-sheet__grab";
      sheet.appendChild(grab);

      // Explicit close so the user isn't forced to create a ride just because the sheet
      // opened — dismisses without onSave, leaving the journey in its current (waiting) state.
      const closeX = document.createElement("button");
      closeX.type = "button";
      closeX.className = "inr-sheet__close";
      closeX.setAttribute("aria-label", T("Close"));
      closeX.innerHTML = "&times;";
      closeX.addEventListener("click", function () { closeVia = "x"; close(); });
      sheet.appendChild(closeX);

      // Title
      const titleEl = document.createElement("h4");
      titleEl.textContent = T("How was the spot?");
      sheet.appendChild(titleEl);

      // ── 5-star rating (required — Ride On! stays disabled until a star is tapped) ──
      let rating = 0;
      const starsEl = document.createElement("div");
      starsEl.className = "inr-stars";
      const starEls = [];
      for (let i = 1; i <= 5; i++) {
        const star = document.createElement("span");
        star.className = "inr-star";
        star.setAttribute("data-value", String(i));
        star.textContent = "★";
        star.addEventListener("click", (function (val) {
          return function () { rating = val; updateStars(); updateRideOnBtn(); };
        }(i)));
        starsEl.appendChild(star);
        starEls.push(star);
      }
      function updateStars() {
        starEls.forEach(function (s, idx) {
          s.classList.toggle("inr-star--on", idx < rating);
        });
      }
      sheet.appendChild(starsEl);

      // ── Vehicle-kind chips: single-select, default = car ──────────────────────
      let vehicleKind = "car";
      const vehicleField = document.createElement("div");
      vehicleField.className = "inr-field";
      const vehicleLabel = document.createElement("label");
      vehicleLabel.textContent = T("Who picked you up?");
      vehicleField.appendChild(vehicleLabel);
      const vehicleChipsEl = document.createElement("div");
      vehicleChipsEl.className = "inr-chips";
      [
        { code: "car",   label: "🚗 " + T("Car")   },
        { code: "truck", label: "🚚 " + T("Truck") },
        { code: "van",   label: "🚐 " + T("Van")   },
      ].forEach(function (opt) {
        const chip = document.createElement("button");
        chip.type = "button";
        // inr-optchip (not inr-chip) avoids the CSS collision with the fixed status
        // pill — both are bare selectors of equal specificity and would merge otherwise.
        chip.className = "inr-optchip" + (opt.code === "car" ? " inr-optchip--on" : "");
        chip.textContent = opt.label;
        chip.setAttribute("data-code", opt.code);
        chip.addEventListener("click", function () {
          vehicleKind = opt.code;
          // Single-select: deactivate siblings, activate tapped chip.
          vehicleChipsEl.querySelectorAll(".inr-optchip").forEach(function (c) {
            c.classList.toggle("inr-optchip--on", c.getAttribute("data-code") === vehicleKind);
          });
        });
        vehicleChipsEl.appendChild(chip);
      });
      vehicleField.appendChild(vehicleChipsEl);
      sheet.appendChild(vehicleField);

      // ── Signal chips: multi-select (array of codes sent to /ride) ─────────────
      // Codes verified against ride_form.html datalist: thumb / sign / ask.
      const signals = new Set();
      const signalField = document.createElement("div");
      signalField.className = "inr-field";
      const signalLabel = document.createElement("label");
      signalLabel.textContent = T("How did you signal?");
      signalField.appendChild(signalLabel);
      const signalChipsEl = document.createElement("div");
      signalChipsEl.className = "inr-chips";
      [
        { code: "thumb", label: "👍 " + T("Thumb")  },
        { code: "sign",  label: "📝 " + T("Sign")   },
        { code: "ask",   label: "🗣 " + T("Asking") },
        { code: "unsolicited", label: "🚗 " + T("Driver just stopped") },
      ].forEach(function (opt) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "inr-optchip"; // inr-optchip: distinct from status-pill .inr-chip
        chip.textContent = opt.label;
        chip.setAttribute("data-code", opt.code);
        chip.addEventListener("click", function () {
          // Toggle: each signal method can be selected independently, except "unsolicited"
          // (driver stopped with no signal made) which is exclusive with thumb/sign/ask.
          if (signals.has(opt.code)) { signals.delete(opt.code); chip.classList.remove("inr-optchip--on"); }
          else { signals.add(opt.code); chip.classList.add("inr-optchip--on"); }
          const exclusive = opt.code === "unsolicited";
          if (signals.has(opt.code)) {
            signalChipsEl.querySelectorAll(".inr-optchip").forEach(function (c) {
              const other = c.getAttribute("data-code");
              const clash = exclusive ? other !== "unsolicited" : other === "unsolicited";
              if (clash) { signals.delete(other); c.classList.remove("inr-optchip--on"); }
            });
          }
        });
        signalChipsEl.appendChild(chip);
        // maps#732: in KZ/KG the "thumb" gesture is a downward hand wave. Relabel the chip and
        // store the data standard's own "waving" method, carrying over a choice already made.
        if (opt.code === "thumb" && window.SignalCountry) {
          const pu = (journeyStore.get() || {}).pickup;
          if (pu && isFinite(pu.lat) && isFinite(pu.lon)) {
            window.SignalCountry.isHandWaveAt(+pu.lat, +pu.lon).then(function (yes) {
              if (!yes) return;
              chip.textContent = "🫳 " + T("Hand wave");
              opt.code = "waving";
              chip.setAttribute("data-code", "waving");
              if (signals.delete("thumb")) signals.add("waving");
            });
          }
        }
      });
      signalField.appendChild(signalChipsEl);
      sheet.appendChild(signalField);

      // ── Driver's stated reason: optional, single-select, no free text ─────────
      // These are existing ReasonToPickUpEnum codes already accepted by /ride.
      // Keep the high-completion pickup sheet to five plain-language choices;
      // the full edit sheet still exposes every standard value later.
      let driverReason = "";
      const reasonField = document.createElement("div");
      reasonField.className = "inr-field";
      const reasonLabel = document.createElement("label");
      reasonLabel.textContent = T("What did the driver say made them stop? (optional)");
      reasonField.appendChild(reasonLabel);
      const reasonChipsEl = document.createElement("div");
      reasonChipsEl.className = "inr-chips";
      // EXP-1201b: "Hitchhiked before" led (49 of 314 answers) while being the first button,
      // so the lead may be first-option bias. Half of browsers see the options in a random
      // order; the answer event logs the arm and the tapped position to separate the two.
      const reasonOrderArm = (window.hmVariant || function (_n, v) { return v[0]; })(
        "driver-reason-order-v1", ["fixed", "shuffled"]
      );
      const reasonOptions = [
        { code: "was_hitchhiker", label: "🎒 " + T("Hitchhiked before") },
        { code: "hospitality_norm", label: "🫶 " + T("Likes helping strangers") },
        { code: "social_exchange", label: "💬 " + T("Wanted company") },
        { code: "curiosity", label: "❓ " + T("Curious") },
        { code: "wanted_driver", label: "🚗 " + T("Wanted help driving / navigating") },
        { code: "elevated_mood", label: "😊 " + T("In a good mood / feeling generous") },
        { code: "sympathy", label: "🤝 " + T("Felt sorry for me") },
      ];
      if (reasonOrderArm === "shuffled") {
        for (let i = reasonOptions.length - 1; i > 0; i--) {
          const k = Math.floor(Math.random() * (i + 1));
          const t = reasonOptions[i]; reasonOptions[i] = reasonOptions[k]; reasonOptions[k] = t;
        }
      }
      reasonOptions.forEach(function (opt) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "inr-optchip";
        chip.textContent = opt.label;
        chip.setAttribute("data-code", opt.code);
        chip.addEventListener("click", function () {
          driverReason = driverReason === opt.code ? "" : opt.code;
          reasonChipsEl.querySelectorAll(".inr-optchip").forEach(function (candidate) {
            candidate.classList.toggle(
              "inr-optchip--on", candidate.getAttribute("data-code") === driverReason
            );
          });
        });
        reasonChipsEl.appendChild(chip);
      });
      reasonField.appendChild(reasonChipsEl);
      sheet.appendChild(reasonField);

      // ── Optional comment ───────────────────────────────────────────────────────
      const commentField = document.createElement("div");
      commentField.className = "inr-field";
      const commentLabel = document.createElement("label");
      commentLabel.textContent = T("Comment (optional)");
      commentField.appendChild(commentLabel);
      const textarea = document.createElement("textarea");
      textarea.className = "inr-sheet__textarea";
      textarea.placeholder = T("Anything worth noting about this spot…");
      commentField.appendChild(textarea);
      // Licensing notice: comment + username are published under CC BY-SA 4.0 (the
      // database as a whole is ODbL). Keep users aware of what they agree to on submit.
      const licenseNote = document.createElement("p");
      licenseNote.className = "inr-sheet__license";
      licenseNote.style.cssText = "font-size:11px;color:#999;margin:4px 0 0;line-height:1.4;";
      licenseNote.innerHTML = T("Published publicly. Your comment and username are licensed {ccbysa}; the database is {odbl}.", {
        ccbysa: '<a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>',
        odbl: '<a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noopener">ODbL</a>',
      });
      commentField.appendChild(licenseNote);
      sheet.appendChild(commentField);

      // ── Ride On! CTA (green, disabled until rating chosen) ────────────────────
      const jRo = journeyStore.get();
      if (jRo && !jRo.ratingOptArm) {
        jRo.ratingOptArm = (window.hmVariant || function (_n, v) { return v[0]; })("ride_rating_optional_v1", ["ctrl", "opt"]);
        journeyStore.set(jRo);
      }
      const ratingOptional = !!(jRo && jRo.ratingOptArm === "opt");
      const rideOnBtn = document.createElement("button");
      rideOnBtn.type = "button";
      rideOnBtn.className = "inr-big inr-big--green inr-sheet__save" + (ratingOptional ? "" : " inr-disabled");
      rideOnBtn.disabled = !ratingOptional;
      rideOnBtn.innerHTML = '<i class="fa-solid fa-check"></i> ' + T("Ride On!");
      function updateRideOnBtn() {
        const ready = ratingOptional || rating > 0;
        rideOnBtn.disabled = !ready;
        rideOnBtn.classList.toggle("inr-disabled", !ready);
      }
      rideOnBtn.addEventListener("click", function () {
        if (!rating && !ratingOptional) return; // guard: button should be disabled, but double-check
        const details = {
          rating: rating,
          vehicle_kind: vehicleKind,
          signal: Array.from(signals),
          driver_reason_to_pick_up: driverReason ? [driverReason] : [],
          comment: textarea.value.trim(),
        };
        if (driverReason) {
          hmTrack("driver_reason_answered", {
            reason: driverReason,
            order: reasonOrderArm,
            pos: reasonOptions.findIndex(function (x) { return x.code === driverReason; }) + 1,
          });
        }
        saved = true;
        close();
        onSave(details);
      });
      sheet.appendChild(rideOnBtn);

      // #1112: a sheet closed without Ride On! leaves the journey waiting and logs no ride;
      // record how it was dismissed (and whether a star was set) to see where rides are lost.
      let saved = false;
      let closeVia = "other";
      function close() {
        if (!saved && scrim.parentNode) {
          hmTrack("ride_sheet_dismissed", Object.assign({ via: closeVia, rated: rating > 0 ? "yes" : "no" }, cohortProps(journeyStore.get())));
        }
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
      }

      // Scrim tap (outside the sheet) dismisses without saving.
      scrim.addEventListener("click", function () { closeVia = "scrim"; close(); });

      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      hmTrack("driver_reason_prompt_shown");
      journeyUI._openDialog = { close };
      return { close };
    },

    // In-ride driver/vehicle detail entry with two live completeness meters. Seeded
    // from the current details; onSave(fields) fires on Save with the canonical field
    // names. NOT a submission — the caller merges the result onto the journey.
    detailsSheet(seed, onSave) {
      if (journeyUI._openDialog) journeyUI._openDialog.close();
      const ch = _choices || { reasons: [], genders: [], languages: [], countries: [], plate_countries: [], vehicle_kinds: [], passenger_kinds: [] };
      // Working copy of the fields, seeded from `seed`.
      const f = {
        driver_reason_to_pick_up: (seed.driver_reason_to_pick_up || []).slice(),
        driver_gender: seed.driver_gender || "",
        driver_companions: (seed.driver_companions === 0 || seed.driver_companions) ? String(seed.driver_companions) : "",
        driver_age: (seed.driver_age === 0 || seed.driver_age) ? seed.driver_age : "",
        driver_origin_country: seed.driver_origin_country || "",
        driver_languages: (seed.driver_languages || []).slice(),
        vehicle_kind: seed.vehicle_kind || "",
        vehicle_license_plate_country: seed.vehicle_license_plate_country || "",
        vehicle_make: seed.vehicle_make || "",
        vehicle_model: seed.vehicle_model || "",
      };

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";
      const sheet = document.createElement("div");
      sheet.className = "inr-sheet inr-sheet--scroll";

      const grab = document.createElement("div"); grab.className = "inr-sheet__grab"; sheet.appendChild(grab);
      const closeX = document.createElement("button");
      closeX.type = "button"; closeX.className = "inr-sheet__close"; closeX.setAttribute("aria-label", T("Close"));
      closeX.innerHTML = "&times;"; closeX.addEventListener("click", function () { close(); });
      sheet.appendChild(closeX);

      const titleEl = document.createElement("h4"); titleEl.textContent = T("Driver & vehicle details"); sheet.appendChild(titleEl);

      // ── Two tabs (Driver / Vehicle), each a fill-bar of its own section's
      //    completeness. Only the active panel shows; the fill bars update live. ──
      const tabbar = document.createElement("div"); tabbar.className = "inr-tabbar";
      const driverPanel = document.createElement("div"); driverPanel.className = "inr-tabpanel";
      const vehiclePanel = document.createElement("div"); vehiclePanel.className = "inr-tabpanel";
      const driverTab = makeTab(T("Driver")); const vehicleTab = makeTab(T("Vehicle"));
      tabbar.appendChild(driverTab.el); tabbar.appendChild(vehicleTab.el);
      sheet.appendChild(tabbar); sheet.appendChild(driverPanel); sheet.appendChild(vehiclePanel);

      function showTab(which) {
        const onDriver = which === "driver";
        driverPanel.style.display = onDriver ? "" : "none";
        vehiclePanel.style.display = onDriver ? "none" : "";
        driverTab.el.classList.toggle("inr-tab--on", onDriver);
        vehicleTab.el.classList.toggle("inr-tab--on", !onDriver);
      }
      driverTab.el.addEventListener("click", function () { showTab("driver"); });
      vehicleTab.el.addEventListener("click", function () { showTab("vehicle"); });

      function refreshMeters() {
        const s = demographicScores(f);
        driverTab.set(s.driver.pct); vehicleTab.set(s.vehicle.pct);
        makeModelWrap.style.display = (ch.passenger_kinds.indexOf(f.vehicle_kind) !== -1) ? "" : "none";
      }
      // A tab is a button: label + its section's % on top, a thin fill bar beneath.
      function makeTab(label) {
        const el = document.createElement("button"); el.type = "button"; el.className = "inr-tab";
        const top = document.createElement("span"); top.className = "inr-tab__top";
        const l = document.createElement("span"); l.className = "inr-tab__label"; l.textContent = label;
        const pct = document.createElement("span"); pct.className = "inr-tab__pct";
        top.appendChild(l); top.appendChild(pct);
        const track = document.createElement("span"); track.className = "inr-tab__track";
        const fill = document.createElement("span"); fill.className = "inr-tab__fill"; track.appendChild(fill);
        el.appendChild(top); el.appendChild(track);
        return { el: el, set: function (p) { fill.style.width = p + "%"; pct.textContent = p + "%"; } };
      }

      // ── Field builders (chips single/multi, stepper, searchable select) ──────
      function fieldWrap(labelText) {
        const w = document.createElement("div"); w.className = "inr-field";
        const l = document.createElement("label"); l.textContent = labelText; w.appendChild(l);
        return w;
      }
      // Single-select chips (gender). choices: [[code,label],…]
      function chipSingle(w, choices, getVal, setVal) {
        const row = document.createElement("div"); row.className = "inr-chips";
        choices.forEach(function (pair) {
          const b = document.createElement("button"); b.type = "button"; b.className = "inr-optchip";
          b.textContent = pair[1]; b.setAttribute("data-code", pair[0]);
          if (getVal() === pair[0]) b.classList.add("inr-optchip--on");
          b.addEventListener("click", function () {
            setVal(getVal() === pair[0] ? "" : pair[0]); // tap again clears
            row.querySelectorAll(".inr-optchip").forEach(function (c) {
              c.classList.toggle("inr-optchip--on", c.getAttribute("data-code") === getVal());
            });
            refreshMeters();
          });
          row.appendChild(b);
        });
        w.appendChild(row);
      }
      // Multi-select chips (reasons, languages). arr is the working array of codes.
      function chipMulti(w, choices, arr) {
        const row = document.createElement("div"); row.className = "inr-chips";
        choices.forEach(function (pair) {
          const b = document.createElement("button"); b.type = "button"; b.className = "inr-optchip"; b.textContent = pair[1];
          if (arr.indexOf(pair[0]) !== -1) b.classList.add("inr-optchip--on");
          b.addEventListener("click", function () {
            const i = arr.indexOf(pair[0]);
            if (i === -1) { arr.push(pair[0]); b.classList.add("inr-optchip--on"); }
            else { arr.splice(i, 1); b.classList.remove("inr-optchip--on"); }
            refreshMeters();
          });
          row.appendChild(b);
        });
        w.appendChild(row);
      }
      // Searchable select for long lists (country, plate country). choices pairs [code,name].
      function searchSelect(w, choices, placeholder, getVal, setVal) {
        const input = document.createElement("input"); input.type = "text"; input.className = "inr-cohitch-input";
        input.placeholder = placeholder; input.setAttribute("autocomplete", "off");
        const cur = choices.find(function (p) { return p[0] === getVal(); });
        if (cur) input.value = cur[1];
        const list = document.createElement("ul"); list.className = "inr-cohitch-suggest"; list.style.display = "none";
        const wrap = document.createElement("div"); wrap.className = "inr-cohitch-inputwrap";
        wrap.appendChild(input); wrap.appendChild(list); w.appendChild(wrap);
        input.addEventListener("input", function () {
          const q = input.value.trim().toLowerCase();
          list.innerHTML = "";
          if (!q) { list.style.display = "none"; setVal(""); refreshMeters(); return; }
          choices.filter(function (p) { return p[1].toLowerCase().indexOf(q) !== -1; }).slice(0, 8).forEach(function (p) {
            const li = document.createElement("li"); li.textContent = p[1];
            li.addEventListener("mousedown", function (e) { e.preventDefault(); input.value = p[1]; setVal(p[0]); list.style.display = "none"; refreshMeters(); });
            list.appendChild(li);
          });
          list.style.display = list.children.length ? "block" : "none";
        });
      }

      // Number-plate country: search by the code shown on the plate (e.g. "D", "F",
      // "GB") OR the country name, matching the historic "log a past ride" form.
      // triples are [iso_alpha2, plate_code, name]; we store the ISO alpha-2.
      function plateSelect(w, triples, getVal, setVal) {
        const input = document.createElement("input"); input.type = "text"; input.className = "inr-cohitch-input";
        input.placeholder = T("License plate code (e.g. D, F, GB)…"); input.setAttribute("autocomplete", "off");
        const cur = triples.find(function (t) { return t[0] === getVal(); });
        if (cur) input.value = cur[1];
        const list = document.createElement("ul"); list.className = "inr-cohitch-suggest"; list.style.display = "none";
        const wrap = document.createElement("div"); wrap.className = "inr-cohitch-inputwrap";
        wrap.appendChild(input); wrap.appendChild(list); w.appendChild(wrap);
        input.addEventListener("input", function () {
          const q = input.value.trim().toLowerCase();
          list.innerHTML = "";
          if (!q) { list.style.display = "none"; setVal(""); refreshMeters(); return; }
          triples.filter(function (t) { return t[1].toLowerCase().indexOf(q) !== -1 || t[2].toLowerCase().indexOf(q) !== -1; }).slice(0, 8).forEach(function (t) {
            const li = document.createElement("li"); li.textContent = t[1] + " — " + t[2];
            li.addEventListener("mousedown", function (e) { e.preventDefault(); input.value = t[1]; setVal(t[0]); list.style.display = "none"; refreshMeters(); });
            list.appendChild(li);
          });
          list.style.display = list.children.length ? "block" : "none";
        });
      }
      // Tag autocomplete (LinkedIn-skill style): type to search, tap a suggestion to add
      // it as a removable tag. arr is the working array of codes; already-added codes are
      // excluded from suggestions. choices are [code, name] pairs.
      function tagAutocomplete(w, choices, arr) {
        const wrap = document.createElement("div"); wrap.className = "inr-cohitch-inputwrap";
        const tags = document.createElement("div"); tags.className = "inr-tags";
        const input = document.createElement("input"); input.type = "text"; input.className = "inr-cohitch-input";
        input.placeholder = T("Type a language…"); input.setAttribute("autocomplete", "off");
        const list = document.createElement("ul"); list.className = "inr-cohitch-suggest"; list.style.display = "none";
        wrap.appendChild(tags); wrap.appendChild(input); wrap.appendChild(list); w.appendChild(wrap);
        function nameFor(code) { const p = choices.find(function (c) { return c[0] === code; }); return p ? p[1] : code; }
        function renderTags() {
          tags.innerHTML = "";
          arr.forEach(function (code) {
            const t = document.createElement("span"); t.className = "inr-tag"; t.textContent = nameFor(code);
            const x = document.createElement("button"); x.type = "button"; x.className = "inr-tag__x"; x.setAttribute("aria-label", T("Remove")); x.innerHTML = "&times;";
            x.addEventListener("click", function () { const i = arr.indexOf(code); if (i !== -1) arr.splice(i, 1); renderTags(); refreshMeters(); });
            t.appendChild(x); tags.appendChild(t);
          });
        }
        input.addEventListener("input", function () {
          const q = input.value.trim().toLowerCase();
          list.innerHTML = "";
          if (!q) { list.style.display = "none"; return; }
          choices.filter(function (p) { return arr.indexOf(p[0]) === -1 && p[1].toLowerCase().indexOf(q) !== -1; }).slice(0, 8).forEach(function (p) {
            const li = document.createElement("li"); li.textContent = p[1];
            li.addEventListener("mousedown", function (e) {
              e.preventDefault();
              if (arr.indexOf(p[0]) === -1) arr.push(p[0]);
              input.value = ""; list.style.display = "none"; renderTags(); refreshMeters();
            });
            list.appendChild(li);
          });
          list.style.display = list.children.length ? "block" : "none";
        });
        renderTags();
      }

      // ── Driver tab ───────────────────────────────────────────────────────────
      const reasonF = fieldWrap(T("Why did they pick you up?")); chipMulti(reasonF, ch.reasons, f.driver_reason_to_pick_up); driverPanel.appendChild(reasonF);
      const genderF = fieldWrap(T("Driver gender")); chipSingle(genderF, ch.genders, function () { return f.driver_gender; }, function (v) { f.driver_gender = v; }); driverPanel.appendChild(genderF);
      const compF = fieldWrap(T("Other people in the car (besides the driver)"));
      chipSingle(compF, [["0", T("Driver alone")], ["1", T("1 other")], ["2", T("2 others")], ["3", T("3 or more")]],
        function () { return f.driver_companions; }, function (v) { f.driver_companions = v; });
      driverPanel.appendChild(compF);
      const ageF = fieldWrap(T("Approx. driver age"));
      const ageHelp = document.createElement("div"); ageHelp.className = "inr-field__help"; ageHelp.textContent = T("A rough guess is fine."); ageF.appendChild(ageHelp);
      const age = document.createElement("input"); age.type = "number"; age.min = "0"; age.max = "120"; age.className = "inr-cohitch-input"; age.inputMode = "numeric";
      if (f.driver_age !== "") age.value = f.driver_age;
      age.addEventListener("input", function () { f.driver_age = age.value === "" ? "" : parseInt(age.value, 10); refreshMeters(); });
      ageF.appendChild(age); driverPanel.appendChild(ageF);
      const originF = fieldWrap(T("Driver's country")); searchSelect(originF, ch.countries, T("Search country…"), function () { return f.driver_origin_country; }, function (v) { f.driver_origin_country = v; }); driverPanel.appendChild(originF);
      const langF = fieldWrap(T("Languages spoken")); tagAutocomplete(langF, ch.languages, f.driver_languages); driverPanel.appendChild(langF);

      // ── Vehicle tab ──────────────────────────────────────────────────────────
      const kindF = fieldWrap(T("Vehicle"));
      chipSingle(kindF, ch.vehicle_kinds.map(function (p) { return [p[0], p[1] + " " + p[0]]; }), function () { return f.vehicle_kind; }, function (v) { f.vehicle_kind = v; });
      vehiclePanel.appendChild(kindF);
      const plateF = fieldWrap(T("Number-plate country")); plateSelect(plateF, ch.plate_countries, function () { return f.vehicle_license_plate_country; }, function (v) { f.vehicle_license_plate_country = v; }); vehiclePanel.appendChild(plateF);
      // make/model — passenger vehicles only, optional (not scored). Hidden for other kinds by refreshMeters().
      const makeModelWrap = document.createElement("div");
      const makeF = fieldWrap(T("Make (optional)")); const make = document.createElement("input"); make.type = "text"; make.className = "inr-cohitch-input"; make.value = f.vehicle_make; make.addEventListener("input", function () { f.vehicle_make = make.value; refreshMeters(); }); makeF.appendChild(make); makeModelWrap.appendChild(makeF);
      const modelF = fieldWrap(T("Model (optional)")); const model = document.createElement("input"); model.type = "text"; model.className = "inr-cohitch-input"; model.value = f.vehicle_model; model.addEventListener("input", function () { f.vehicle_model = model.value; refreshMeters(); }); modelF.appendChild(model); makeModelWrap.appendChild(modelF);
      vehiclePanel.appendChild(makeModelWrap);

      const saveBtn = document.createElement("button");
      saveBtn.type = "button"; saveBtn.className = "inr-big inr-big--green inr-sheet__save";
      saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> ' + T("Save details");
      saveBtn.addEventListener("click", function () { close(); onSave(f); });
      sheet.appendChild(saveBtn);

      function close() {
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
      }
      scrim.addEventListener("click", close);
      document.body.appendChild(scrim); document.body.appendChild(sheet);
      journeyUI._openDialog = { close };
      showTab("driver");
      refreshMeters();
      return { close };
    },

    // Start-of-journey modal: optional co-hitcher entry (reuses /search_usernames).
    // onStart(coHitchhikers[]) fires on "Start hitching" or when the visitor skips
    // this optional step by dismissing it. A programmatic close remains inert.
    coHitcherSheet(onStart) {
      if (journeyUI._openDialog) journeyUI._openDialog.close();
      const selected = [];
      const self = (window.USERNAME || "").toLowerCase();

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";
      const sheet = document.createElement("div");
      sheet.className = "inr-sheet";

      const grab = document.createElement("div");
      grab.className = "inr-sheet__grab";
      sheet.appendChild(grab);

      const closeX = document.createElement("button");
      closeX.type = "button";
      closeX.className = "inr-sheet__close";
      closeX.setAttribute("aria-label", T("Close"));
      closeX.innerHTML = "&times;";
      closeX.addEventListener("click", function () { close("close-x"); });
      sheet.appendChild(closeX);

      const titleEl = document.createElement("h4");
      titleEl.textContent = T("Anybody hitching with you");
      sheet.appendChild(titleEl);

      // Logged-in confirmation line ("You're hitching as @name"); omitted when anonymous.
      if (window.USERNAME) {
        const who = document.createElement("p");
        who.className = "inr-sheet__sub";
        who.textContent = T("You're hitching as @{username}", { username: window.USERNAME });
        sheet.appendChild(who);
      }

      const field = document.createElement("div");
      field.className = "inr-field";
      const chips = document.createElement("div");
      chips.className = "inr-cohitch-chips";
      field.appendChild(chips);

      const inputWrap = document.createElement("div");
      inputWrap.className = "inr-cohitch-inputwrap";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "inr-cohitch-input";
      input.setAttribute("autocomplete", "off");
      input.setAttribute("maxlength", "32");
      input.placeholder = T("Add co-hitchhiker username…");
      const suggest = document.createElement("ul");
      suggest.className = "inr-cohitch-suggest";
      suggest.style.display = "none";
      inputWrap.appendChild(input);
      inputWrap.appendChild(suggest);
      field.appendChild(inputWrap);
      sheet.appendChild(field);

      // "Add anonymous" — a co-hitcher with no account. Multiple are allowed; the backend
      // turns each "Anonymous" entry in co_hitchhiker into an anonymous hitchhiker. The
      // gendered variants post "Anonymous:male" / "Anonymous:female" so the gender reaches
      // Nostr as that hitchhiker's `gender` (see publish_ride.py).
      const anonRow = document.createElement("div");
      anonRow.className = "inr-cohitch-anonrow";
      [
        { gender: "", label: T("Add anonymous") },
        { gender: "male", label: T("Anonymous ♂") },
        { gender: "female", label: T("Anonymous ♀") },
      ].forEach(function (opt) {
        const anonBtn = document.createElement("button");
        anonBtn.type = "button";
        anonBtn.className = "inr-cohitch-anon";
        anonBtn.innerHTML = '<i class="fa-solid fa-user-secret" aria-hidden="true"></i> ' + opt.label;
        anonBtn.addEventListener("click", function () { addAnonymous(opt.gender); });
        anonRow.appendChild(anonBtn);
      });
      sheet.appendChild(anonRow);

      // Chips show the gender as a symbol; the raw token is what's sent on submit.
      function chipLabel(name) {
        if (name === "Anonymous:male") return T("Anonymous ♂");
        if (name === "Anonymous:female") return T("Anonymous ♀");
        return name;
      }

      function renderChips() {
        chips.innerHTML = "";
        selected.forEach(function (name) {
          const chip = document.createElement("span");
          chip.className = "inr-cohitch-chip";
          chip.textContent = chipLabel(name);
          const x = document.createElement("button");
          x.type = "button";
          x.className = "inr-cohitch-chip__x";
          x.setAttribute("aria-label", T("Remove {name}", { name: chipLabel(name) }));
          x.innerHTML = "&times;";
          x.addEventListener("click", function () {
            const i = selected.indexOf(name);
            if (i !== -1) selected.splice(i, 1);
            renderChips();
          });
          chip.appendChild(x);
          chips.appendChild(chip);
        });
      }

      function addName(name) {
        name = (name || "").trim();
        // Skip blanks, the creator's own username, and duplicates (case-insensitive).
        if (!name || name.toLowerCase() === self) { input.value = ""; return; }
        if (selected.some(function (n) { return n.toLowerCase() === name.toLowerCase(); })) { input.value = ""; return; }
        selected.push(name);
        renderChips();
        input.value = "";
        suggest.style.display = "none";
      }

      function addAnonymous(gender) {
        // No account, so no username to dedupe/self-exclude — and multiple anonymous
        // co-hitchers are allowed (the backend counts each "Anonymous" entry).
        selected.push(gender ? "Anonymous:" + gender : "Anonymous");
        renderChips();
      }

      let debounce = null;
      input.addEventListener("input", function () {
        const q = input.value.trim();
        if (debounce) clearTimeout(debounce);
        if (q.length < 1) { suggest.style.display = "none"; return; }
        debounce = setTimeout(function () {
          fetch("/search_usernames?q=" + encodeURIComponent(q))
            .then(function (r) { return r.json(); })
            .then(function (names) {
              suggest.innerHTML = "";
              if (!names || names.length === 0) { suggest.style.display = "none"; return; }
              names.forEach(function (name) {
                const li = document.createElement("li");
                li.textContent = name;
                // mousedown (not click) so it fires before the input's blur.
                li.addEventListener("mousedown", function (e) { e.preventDefault(); addName(name); });
                suggest.appendChild(li);
              });
              suggest.style.display = "block";
            })
            .catch(function () { suggest.style.display = "none"; });
        }, 200);
      });

      const startBtn = document.createElement("button");
      startBtn.type = "button";
      startBtn.className = "inr-big inr-big--green inr-sheet__save";
      startBtn.innerHTML = '<i class="fa-solid fa-thumbs-up"></i> ' + T("Start hitching");
      startBtn.addEventListener("click", function () {
        // Fold a half-typed username into the list so it isn't silently lost.
        if (input.value.trim()) addName(input.value);
        const list = selected.slice();
        close("button");
        onStart(list);
      });
      sheet.appendChild(startBtn);

      let closed = false;
      function close(reason) {
        if (closed) return;
        closed = true;
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
        // Reaching this sheet already follows an explicit start choice and, for
        // anonymous visitors, a confirmed location plus "Continue anonymously".
        // Closing an optional companion step should skip it, not erase that intent.
        // Do not start on the no-reason close used by the one-dialog-at-a-time guard.
        if (reason === "scrim" || reason === "close-x") onStart(selected.slice());
      }
      scrim.addEventListener("click", function () { close("scrim"); });

      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      journeyUI._openDialog = { close };
      return { close };
    },

    // Slim give-up sheet: rating + optional comment, no vehicle/signal chips (no ride
    // happened). Replaces the old /ride redirect so a give-up can be captured and queued
    // offline. onSave({ rating, comment }) fires when the user taps Save.
    // #438 slice 2 (2026-09-27): rating is no longer required to Save — the required-star
    // gate was the sheet's own #434-shaped disease, forcing a person who just failed to
    // rate a place before they're allowed to close the screen. A row of reason chips is
    // offered instead, reusing the exact wording the free-text placeholder already
    // suggested ("no traffic, bad pull-in spot") rather than authoring new advice text.
    giveUpSheet(onSave) {
      if (journeyUI._openDialog) journeyUI._openDialog.close();

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";

      const sheet = document.createElement("div");
      sheet.className = "inr-sheet";

      const grab = document.createElement("div");
      grab.className = "inr-sheet__grab";
      sheet.appendChild(grab);

      // Explicit close so the user isn't forced to log a give-up just because the sheet
      // opened — dismisses without onSave, leaving the journey in its current (waiting) state.
      const closeX = document.createElement("button");
      closeX.type = "button";
      closeX.className = "inr-sheet__close";
      closeX.setAttribute("aria-label", T("Close"));
      closeX.innerHTML = "&times;";
      closeX.addEventListener("click", function () { close(); });
      sheet.appendChild(closeX);

      const titleEl = document.createElement("h4");
      titleEl.textContent = T("How was the spot?");
      sheet.appendChild(titleEl);

      const subEl = document.createElement("p");
      subEl.className = "inr-sheet__sub";
      subEl.textContent = T("You waited here without a ride — rate the spot so others know.");
      sheet.appendChild(subEl);

      // ── 5-star rating (optional since #438 slice 2 — Save no longer waits on it) ──
      let rating = 0;
      const starsEl = document.createElement("div");
      starsEl.className = "inr-stars";
      const starEls = [];
      for (let i = 1; i <= 5; i++) {
        const star = document.createElement("span");
        star.className = "inr-star";
        star.setAttribute("data-value", String(i));
        star.textContent = "★";
        star.addEventListener("click", (function (val) {
          return function () { rating = val; updateStars(); };
        }(i)));
        starsEl.appendChild(star);
        starEls.push(star);
      }
      function updateStars() {
        starEls.forEach(function (s, idx) { s.classList.toggle("inr-star--on", idx < rating); });
      }
      sheet.appendChild(starsEl);

      // ── Give-up reason chips: optional, multi-select, no free text ────────────
      // Labels are the exact words the sheet's own comment placeholder already
      // suggested ("no traffic, bad pull-in spot") — a chip-label reorg of existing
      // product wording, not authored advice content. Tracked so the register can
      // finally see *why* people give up, not just that they did.
      const reasons = new Set();
      const reasonField = document.createElement("div");
      reasonField.className = "inr-field";
      const reasonLabel = document.createElement("label");
      reasonLabel.textContent = T("What happened? (optional)");
      reasonField.appendChild(reasonLabel);
      const reasonChipsEl = document.createElement("div");
      reasonChipsEl.className = "inr-chips";
      [
        { code: "no_traffic", label: "🚗 " + T("No traffic") },
        { code: "bad_pull_in_spot", label: "🅿️ " + T("Bad pull-in spot") },
      ].forEach(function (opt) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "inr-optchip";
        chip.textContent = opt.label;
        chip.setAttribute("data-code", opt.code);
        chip.addEventListener("click", function () {
          if (reasons.has(opt.code)) { reasons.delete(opt.code); chip.classList.remove("inr-optchip--on"); }
          else { reasons.add(opt.code); chip.classList.add("inr-optchip--on"); hmTrack("giveup_reason_selected", { reason: opt.code }); }
        });
        reasonChipsEl.appendChild(chip);
      });
      reasonField.appendChild(reasonChipsEl);
      sheet.appendChild(reasonField);

      // ── Optional comment ──────────────────────────────────────────────────────
      const commentField = document.createElement("div");
      commentField.className = "inr-field";
      const commentLabel = document.createElement("label");
      commentLabel.textContent = T("Comment (optional)");
      commentField.appendChild(commentLabel);
      const textarea = document.createElement("textarea");
      textarea.className = "inr-sheet__textarea";
      textarea.placeholder = T("e.g. no traffic, bad pull-in spot…");
      commentField.appendChild(textarea);
      // Licensing notice: comment + username are published under CC BY-SA 4.0 (the
      // database as a whole is ODbL). Keep users aware of what they agree to on submit.
      const licenseNote = document.createElement("p");
      licenseNote.className = "inr-sheet__license";
      licenseNote.style.cssText = "font-size:11px;color:#999;margin:4px 0 0;line-height:1.4;";
      licenseNote.innerHTML = T("Published publicly. Your comment and username are licensed {ccbysa}; the database is {odbl}.", {
        ccbysa: '<a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>',
        odbl: '<a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noopener">ODbL</a>',
      });
      commentField.appendChild(licenseNote);
      sheet.appendChild(commentField);

      // ── Save CTA (always enabled — #438 slice 2 dropped the required-star gate) ──
      // #438 slice-1 residue: the sheet's own abandonment (opened, closed without
      // saving) was invisible — journey_gave_up fires only on Save, so the cost of
      // the required-star gate could not be measured. `saved` separates the two
      // exits so the dismissal count is closes-without-save, not saves.
      let saved = false;
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "inr-big inr-big--green inr-sheet__save";
      saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> ' + T("Save");
      saveBtn.addEventListener("click", function () {
        saved = true;
        close();
        onSave({ rating: rating, reasons: Array.from(reasons), comment: textarea.value.trim() });
      });
      sheet.appendChild(saveBtn);

      function close() {
        if (!saved) hmTrack("giveup_sheet_dismissed", {});
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
      }
      scrim.addEventListener("click", close);

      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      hmTrack("giveup_sheet_shown", {});
      journeyUI._openDialog = { close };
      return { close };
    },

    // Optional nudge on Finish: if driver/vehicle details are incomplete, offer to add
    // them before saving. "Add details" opens the details sheet then continues; "Skip"
    // continues straight to the forced would-ride-again gate. Never blocks — details are
    // optional. seed is the current j.details; onAdd(fields) fires after a save, onSkip()
    // when the user declines. Callers skip this entirely at 100% (nothing to nudge).
    finishNudge(pct, seed, onAdd, onSkip) {
      // `forced` (no scrim dismissal) so the only exits are the two explicit buttons —
      // both proceed the finish, exactly once. Routing a scrim-dismiss through dialog's
      // onClose would double-fire on the "Add details" tap (close() runs before onClick).
      journeyUI.dialog({
        title: T("Add driver & vehicle details?"),
        body: T("This ride is {pct}% complete. Help your fellow hitchers?", { pct }),
        centered: true,
        forced: true,
        actions: [
          // "Add details" opens the details sheet (which closes this dialog via the
          // single-flight guard); its Save fires onAdd, which then continues the finish.
          { label: T("Add details"), cls: "inr-go", onClick: function () {
            journeyUI.detailsSheet(seed, function (fields) { onAdd(fields); });
          } },
          { label: T("Skip"), cls: "inr-grey", onClick: function () { onSkip(); } },
        ],
      });
    },

    // Forced would-ride-again gate on finish: a required Yes/No with no dismissal.
    // Deliberately NOT part of the completeness score — a per-ride sentiment we always
    // capture, independent of the demographic points.
    wouldRideAgainSheet(onAnswer) {
      journeyUI.dialog({
        title: T("Would you accept this ride again?"),
        body: T("One quick question before we save this ride."),
        centered: true,
        forced: true,
        actions: [
          { label: T("Yes"), cls: "inr-go",   onClick: function () { onAnswer(true); } },
          { label: T("No"),  cls: "inr-grey", onClick: function () { onAnswer(false); } },
        ],
      });
    },

    dialog({ title, body, actions, onClose, centered, forced, cancelButton }) {
      // Close any already-open dialog so rapid re-triggers don't stack overlays.
      if (journeyUI._openDialog) journeyUI._openDialog.close();

      // Scrim covers the whole viewport; tapping it cancels the dialog.
      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";

      const card = document.createElement("div");
      // centered: screen-centre modal (e.g. the "Track your rides?" prompt) instead of the
      // default bottom card used for thumb-reachable spot actions.
      card.className = "inride-dialog" + (centered ? " inride-dialog--centered" : "");

      const h = document.createElement("h4");
      h.textContent = title;
      card.appendChild(h);

      const p = document.createElement("p");
      p.textContent = body;
      card.appendChild(p);

      const actionsEl = document.createElement("div");
      actionsEl.className = "inr-actions";

      // reason distinguishes an explicit action button from a scrim tap (or a future
      // dismissal path) for callers that need to treat the two differently -- e.g. a
      // choice with a safe default should still apply it on an accidental scrim tap,
      // not just lose whatever the dialog was for. close() always runs *before* the
      // clicked button's own onClick (see below), so onClose cannot infer this from
      // execution order; it has to be told.
      function close(reason) {
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (card.parentNode) card.parentNode.removeChild(card);
        journeyUI._openDialog = null;
        // Fires on ANY dismissal (button or scrim tap) so callers can clean up
        // transient chrome they attached alongside the dialog (e.g. a preview pin).
        if (onClose) onClose(reason);
      }

      actions.forEach(function (action) {
        const btn = document.createElement("button");
        btn.className = action.cls;
        btn.textContent = action.label;
        btn.addEventListener("click", function () {
          close("button");
          action.onClick();
        });
        actionsEl.appendChild(btn);
      });

      card.appendChild(actionsEl);

      // Explicit way out for dialogs whose every button *does* something (the spot
      // menu: Start Hitching / Log a past ride / Propose a spot). A scrim tap already
      // dismisses, but that affordance is invisible, so the dialog read as inescapable.
      // Same round red × as the journey dock's Cancel, sitting below the actions.
      if (cancelButton && !forced) {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "inr-cancel";
        cancelBtn.setAttribute("aria-label", T("Close"));
        cancelBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
        cancelBtn.addEventListener("click", () => close("cancel-x"));
        card.appendChild(cancelBtn);
      }

      // Tap the scrim (outside the card) to cancel — unless the dialog is `forced`
      // (a required answer, e.g. would-ride-again on finish), where there is no way out
      // but the action buttons. Not passed directly as the listener: that would hand
      // close() the click MouseEvent as `reason` instead of a real one.
      if (!forced) scrim.addEventListener("click", () => close("scrim"));

      document.body.appendChild(scrim);
      document.body.appendChild(card);

      journeyUI._openDialog = { close };
      return { close };
    },
  };

  // ── Permanent contribution bar: "Start Hitchhiking" / "Log a past ride" ──────
  // Give Up / Got a Ride only exist once a journey is running, so the tracker had no
  // visible way in: you had to know about the map long-press or find a spot's "Hitch
  // here". The green half is on screen whenever no journey is active and opens the same
  // waiting-spot picker used after a drop-off ("Use my location" or drag/tap a pin),
  // then hands the confirmed point to the normal start flow — soft login gate,
  // co-hitchers, then the waiting dock with Give Up / Got a Ride.
  //
  // The grey half is the /ride form. Both are the same decision — "record a ride I'm
  // about to take" vs "record one I already took" — so they sit side by side as equal
  // halves instead of the form hiding in the bottom action pane, where it read as a
  // navigation item rather than the primary contribution path.
  //
  // It is mounted once and never removed: every "something else owns the bottom of the
  // screen" case is a CSS rule on #inr-start-bar (see style.css), so there is no
  // show/hide lifecycle to keep in sync with render/teardown. That includes the initial
  // load — the bar is `display: none` until map.js puts `.spots-loaded` on <body>,
  // since mounting happens as soon as window.map exists, long before the map is usable.
  const startLauncher = {
    _el: null,

    mount() {
      if (startLauncher._el) return;
      // Deployments that hide the contribution entry points must not get a second
      // one back through the journey tracker.
      if (window.HIDE_ADD_SPOT_BUTTON) return;

      const bar = document.createElement("div");
      bar.id = "inr-start-bar";
      // Column wrapper so the intent hint (see renderIntentHint) can sit above the
      // two-button row as a full-width line; the row itself keeps the .inr-split
      // equal-halves layout the CSS already expects.
      bar.className = "inr-start-wrap";

      const row = document.createElement("div");
      row.className = "inr-split";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "inr-start-btn";
      // Same classes as the dock buttons so both halves inherit their shape/weight/
      // shadow; the bar rule only tightens the padding for the narrower halves.
      btn.className = "inr-big inr-big--green";
      // fa-thumbs-up is already this app's "start hitching" icon (spot sheet's
      // "Hitch here"); it never shares the screen with the Got a Ride! button.
      btn.innerHTML = '<i class="fa-solid fa-thumbs-up" aria-hidden="true"></i> ' + T("Start Hitchhiking");
      btn.addEventListener("click", startLauncher.open);

      const past = document.createElement("button");
      past.type = "button";
      past.id = "inr-log-past-btn";
      past.className = "inr-big inr-big--green-light";
      // The 🚗💨 the bottom action pane used for "Add your ride", desaturated: it keeps
      // that entry point recognisable while staying visually secondary to the green half.
      past.innerHTML = '<span class="inr-emoji-bw" aria-hidden="true">🚗💨</span> ' + T("Log a past ride");
      past.addEventListener("click", function () {
        // Same funnel step the bottom action pane used to report, so the
        // add_ride_clicked → ride_form_submitted drop-off stays comparable.
        hmTrack("add_ride_clicked", { source: "start-bar" });
        window.location.href = "/ride";
      });

      row.appendChild(btn);
      row.appendChild(past);
      bar.appendChild(row);
      document.body.appendChild(bar);
      // Same reason as the dock/chip: without this a tap falls through to Leaflet and
      // opens whatever spot sits under the bar.
      sealTaps(bar);
      startLauncher._el = bar;
      // The bottom-right map controls are lifted clear of this bar in CSS, which needs
      // its height — and the height is not a constant: the labels wrap to two lines on
      // a narrow screen and reflow when the web font lands. Publish the measured value
      // instead of hardcoding one.
      startLauncher._trackHeight(bar);
      // Lets CSS lift the map controls only where the bar actually exists (a
      // HIDE_ADD_SPOT_BUTTON deployment returns above and never gets here).
      document.body.classList.add("has-start-bar");
      startLauncher.renderIntentHint();
    },

    // A "today" route-intent answer (see routing.js readRouteIntent) earns a one-line
    // nudge above the two buttons, for as long as it stays valid and nobody's already
    // acted on it. Called again from routing.js right after the answer is recorded, so
    // the hint can appear without waiting for a fresh mount().
    renderIntentHint() {
      const bar = startLauncher._el;
      if (!bar) return;
      const existing = document.getElementById("inr-start-hint");
      const rec = window.hmRouteIntent && window.hmRouteIntent.read();
      const shouldShow = !!rec && !rec.dismissed && !journeyStore.get() && journeyLogStore.get().length === 0;
      if (!shouldShow) {
        if (existing) existing.remove();
        return;
      }
      if (existing) return;
      const hint = document.createElement("div");
      hint.id = "inr-start-hint";
      const text = document.createElement("span");
      text.textContent = T("Heading out today? Start tracking when you reach the road.");
      const close = document.createElement("button");
      close.type = "button";
      close.id = "inr-start-hint-close";
      close.setAttribute("aria-label", T("Dismiss"));
      close.innerHTML = "&times;";
      close.addEventListener("click", function (e) {
        e.stopPropagation();
        if (window.hmRouteIntent) window.hmRouteIntent.dismiss();
        hmTrack("route_intent_nudge_dismissed", {});
        hint.remove();
      });
      hint.appendChild(text);
      hint.appendChild(close);
      bar.insertBefore(hint, bar.firstChild);
      hmTrack("route_intent_nudge_shown", {});
    },

    _trackHeight(bar) {
      const publish = () => {
        const h = bar.getBoundingClientRect().height;
        // Skip 0: the bar is display:none until spots load, and writing 0 would drop
        // the map controls back onto it for that window.
        if (h > 0) document.documentElement.style.setProperty("--inr-start-bar-h", h + "px");
      };
      publish();
      // Fires on the display:none → visible transition too, so the var is right from
      // the first frame the bar is on screen.
      if (window.ResizeObserver) new ResizeObserver(publish).observe(bar);
      else window.addEventListener("resize", publish);
    },

    // Opens the same waiting-spot picker used after a drop-off.
    open() {
      if (journeyStore.get()) return; // one journey at a time
      if (document.body.classList.contains("inr-picking")) return; // picker already open
      if (!window.map) return;
      hmTrack("journey_start_button_clicked", {});
      journeyUI.pinConfirm({
        title: T("Where are you waiting?"),
        hint: T("Drag the pin or tap the map, then confirm."),
        confirmLabel: T("Confirm"),
        // Seeded at the map centre so the picker has something to show immediately;
        // "Use my location" and dragging stay available regardless.
        seed: null,
        color: "green",
        // Geolocation is never requested on page load (see map.js), so the map centre
        // at the moment this button is tapped is not the user's location — it's
        // whatever view they happened to be on (a spot they were checking, a
        // last-viewed hash, a default region). Unlike the "Wait somewhere else" picker,
        // there is no just-confirmed point to seed from here, so a silent background
        // fix is worth it: same pattern as "Confirm Drop-off" below, non-blocking and
        // silent on denial/failure, only moves the pin if the user hasn't touched it.
        autoLocate: true,
        // A silent background failure currently cuts confirmation from 79% (GPS
        // succeeded) to 38% (GPS failed): tell the visitor why the pin stayed at
        // the map centre and what already-supported fallback to use.
        notifyAutoLocateFailure: true,
        // Emit journey_start_picker {outcome:"opened"} when the card renders, so
        // the ~38% who open it and leave with no resolution stop being an
        // inferred residual of the button-tap → picker-outcome gap.
        trackOpen: true,
        myLocation: true,
        onOutcome: function (outcome, details) {
          hmTrack("journey_start_picker", Object.assign({ outcome: outcome }, details));
          // IDEAS #1629: Umami cannot cross-tab outcome x perm, so a denied-permission
          // visitor's terminal outcome gets its own event (confirm rate of the ~190 denied).
          if (details && details.perm === "denied" && (outcome === "confirmed" || outcome === "cancelled")) {
            hmTrack("journey_start_picker_denied", { outcome: outcome });
          }
        },
        onConfirm: (latlng) => journeyFlow.startFromChoose(latlng, "start-bar"),
      });
    },
  };

  // ── Entry point from map gestures ────────────────────────────────────────────
  // Returns true if we handled the gesture (so map.js skips its old behavior).
  // Returning false is defensive — currently we always handle when no journey
  // is active, but the fallback keeps the contract explicit.
  window.inrideOnEntryGesture = function (latlng, containerPoint) {
    // One journey at a time. While a journey is active we swallow map gestures so the user
    // can NEVER accidentally drop a pin — EXCEPT once the Finish pin picker is open, where a
    // long-press deliberately repositions the destination pin (the finish location). The
    // picker itself is opened only by the explicit "Finish Ride" button, so long-press can
    // drop a pin only inside that flow. Swallowing otherwise also stops a stray gesture from
    // stacking a second picker card (duplicate ids would break Confirm/Cancel).
    if (journeyStore.get()) {
      if (journeyUI._picking && journeyUI._setPin) journeyUI._setPin(latlng);
      return true;
    }

    // Drop a preview pin at the pressed location so the user can SEE where the
    // journey / spot will start while the choose-action dialog is up (the dialog's
    // scrim dims but doesn't hide it). Removed on any dismissal via onClose. It is
    // static — the semi-transparent scrim blocks dragging anyway; Start Hitching /
    // Log a past ride use the original latlng/containerPoint.
    let previewPin = null;
    if (window.L && window.map) {
      previewPin = L.marker(latlng, {
        icon: L.icon({
          iconUrl: "/static/markers/marker-icon-2x-red.png",
          shadowUrl: "/static/markers/marker-shadow.png",
          iconSize: [25, 41], iconAnchor: [12, 41], shadowSize: [41, 41],
        }),
      }).addTo(window.map);
    }

    journeyUI.dialog({
      title: T("This spot"),
      body: T("Track a ride from here now — or log a ride you already got."),
      onClose: () => { if (previewPin && window.map) window.map.removeLayer(previewPin); previewPin = null; },
      // Every action here commits to a flow, so the dialog needs a visible dismiss.
      cancelButton: true,
      actions: [
        {
          label: T("Start Hitching"),
          cls: "inr-go",
          onClick: () => journeyFlow.startFromChoose(latlng, "map-gesture"),
        },
        {
          label: T("Log a past ride"),
          cls: "inr-ghost",
          // Reuses the existing add-spot flow unchanged; only the label differs.
          onClick: () => window.startAddSpotFromGesture(latlng, containerPoint),
        },
        {
          label: T("Propose a spot"),
          cls: "inr-ghost",
          // Flags a promising spot (blue marker) without logging a ride — never
          // published to Nostr, just stored server-side with a short comment.
          onClick: () => window.startProposeSpotFromGesture(latlng, containerPoint),
        },
      ],
    });
    return true;
  };

  // ── outboxUI: pending-upload chip + detail sheet ─────────────────────────────
  // The chip shows whenever the outbox is non-empty; it turns into a warning when any
  // item permanently failed. Tapping it opens a sheet to see status and Retry / Discard.
  const outboxUI = {
    _chip: null,

    // Relative age like "2m" / "1h" for a queued item.
    _age(ms) {
      const s = Math.floor((Date.now() - ms) / 1000);
      if (s < 60) return s + "s";
      if (s < 3600) return Math.floor(s / 60) + "m";
      return Math.floor(s / 3600) + "h";
    },

    // Create/update/remove the chip to match the current outbox contents.
    refresh() {
      const all = outboxStore.get();
      if (!all.length) {
        if (outboxUI._chip && outboxUI._chip.parentNode) outboxUI._chip.parentNode.removeChild(outboxUI._chip);
        outboxUI._chip = null;
        return;
      }
      const failed = all.some((it) => it.status === "failed");
      if (!outboxUI._chip) {
        const chip = document.createElement("button");
        chip.id = "inr-outbox-chip";
        chip.type = "button";
        chip.addEventListener("click", outboxUI.openSheet);
        document.body.appendChild(chip);
        outboxUI._chip = chip;
      }
      outboxUI._chip.classList.toggle("inr-outbox-chip--failed", failed);
      outboxUI._chip.innerHTML = failed
        ? '<i class="fa-solid fa-triangle-exclamation"></i> ' + T("{n} to upload", { n: all.length })
        : '<i class="fa-solid fa-rotate"></i> ' + T("{n} to upload", { n: all.length });
    },

    // Bottom sheet listing each queued item with per-item status and actions.
    openSheet() {
      if (journeyUI._openDialog) journeyUI._openDialog.close();

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";
      const sheet = document.createElement("div");
      sheet.className = "inr-sheet";

      function close() {
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
      }

      function rebuild() {
        sheet.innerHTML = "";
        const grab = document.createElement("div");
        grab.className = "inr-sheet__grab";
        sheet.appendChild(grab);

        const items = outboxStore.get();
        if (!items.length) { close(); return; } // nothing left — dismiss

        const titleEl = document.createElement("h4");
        titleEl.textContent = T("Rides to upload");
        sheet.appendChild(titleEl);

        const list = document.createElement("div");
        list.className = "inr-outbox-list";
        items.forEach((it) => {
          const row = document.createElement("div");
          row.className = "inr-outbox-row";

          const info = document.createElement("div");
          info.className = "inr-outbox-row__info";
          // Build with DOM nodes + textContent, never innerHTML: it.lastError is a
          // server-provided string (persisted in localStorage) and would be an XSS
          // vector if interpolated into markup.
          const kindLabel = it.kind === "giveup" ? T("Gave up") : T("Ride");
          const strong = document.createElement("strong");
          strong.textContent = kindLabel;
          info.appendChild(strong);
          info.appendChild(document.createTextNode(" · " + T("{age} ago", { age: outboxUI._age(it.createdAt) })));
          info.appendChild(document.createElement("br"));
          const statusEl = document.createElement("span");
          if (it.status === "failed") {
            statusEl.className = "inr-outbox-row__err";
            statusEl.textContent = T("Couldn't save: {error}", { error: it.lastError || "rejected" });
          } else {
            statusEl.className = "inr-outbox-row__wait";
            statusEl.textContent = T("Waiting for connection…");
          }
          info.appendChild(statusEl);
          row.appendChild(info);

          const actions = document.createElement("div");
          actions.className = "inr-outbox-row__actions";

          // Details → view/edit the queued ride (rating, comment, timestamps) before upload.
          const details = document.createElement("button");
          details.type = "button";
          details.className = "inr-outbox-row__btn";
          details.title = T("Details / edit");
          details.innerHTML = '<i class="fa-solid fa-pen"></i>';
          details.addEventListener("click", function () {
            close();               // swap the list for the edit sheet (single dialog at a time)
            outboxUI.editSheet(it); // returns to the list on dismissal
          });
          actions.appendChild(details);

          // Delete → any queued ride (pending or failed), guarded by a confirm.
          const del = document.createElement("button");
          del.type = "button";
          del.className = "inr-outbox-row__btn inr-outbox-row__btn--danger";
          del.title = T("Delete");
          del.innerHTML = '<i class="fa-solid fa-trash"></i>';
          del.addEventListener("click", function () {
            if (window.confirm(T("Delete this ride? It won't be uploaded."))) {
              outboxStore.remove(it.id);
              outboxUI.refresh();
              rebuild();
            }
          });
          actions.appendChild(del);

          row.appendChild(actions);
          list.appendChild(row);
        });
        sheet.appendChild(list);

        // Retry all: reset failed items to pending and kick a flush.
        if (items.some((it) => it.status === "failed")) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "inr-big inr-big--green inr-sheet__save";
          retry.innerHTML = '<i class="fa-solid fa-rotate"></i> ' + T("Retry now");
          retry.addEventListener("click", function () {
            outboxStore.get().forEach(function (it) {
              if (it.status === "failed") outboxStore.update(it.id, { status: "pending" });
            });
            outboxUI.refresh();
            flushOutbox().then(function () { outboxUI.refresh(); rebuild(); });
            rebuild();
          });
          sheet.appendChild(retry);
        }

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "inr-sheet__more";
        closeBtn.textContent = T("Close");
        closeBtn.addEventListener("click", close);
        sheet.appendChild(closeBtn);
      }

      scrim.addEventListener("click", close);
      rebuild();
      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      journeyUI._openDialog = { close };
    },

    // View/edit a queued ride before it uploads. Editable: rating, wait, comment, and the
    // pickup/arrival timestamps (finish rides only — a give-up has no timestamps). Edits are
    // made on a COPY and only committed to the outbox on Save, which also resets a failed
    // item to pending so the corrected ride retries. Dismissing returns to the list sheet.
    editSheet(item) {
      if (journeyUI._openDialog) journeyUI._openDialog.close();
      const body = Object.assign({}, item.body); // work on a copy; commit on Save

      const scrim = document.createElement("div");
      scrim.className = "inride-scrim";
      const sheet = document.createElement("div");
      sheet.className = "inr-sheet";

      const grab = document.createElement("div");
      grab.className = "inr-sheet__grab";
      sheet.appendChild(grab);

      const titleEl = document.createElement("h4");
      titleEl.textContent = item.kind === "giveup" ? T("Gave-up spot") : T("Ride details");
      sheet.appendChild(titleEl);

      // ── Rating (required) ──
      let rating = Number(body.rate) || 0;
      const starsEl = document.createElement("div");
      starsEl.className = "inr-stars";
      const starEls = [];
      for (let i = 1; i <= 5; i++) {
        const star = document.createElement("span");
        star.className = "inr-star" + (i <= rating ? " inr-star--on" : "");
        star.textContent = "★";
        star.addEventListener("click", (function (val) {
          return function () {
            rating = val;
            starEls.forEach(function (s, idx) { s.classList.toggle("inr-star--on", idx < rating); });
          };
        }(i)));
        starsEl.appendChild(star);
        starEls.push(star);
      }
      sheet.appendChild(starsEl);

      // Small helper: labeled field wrapper.
      function field(labelText, input) {
        const f = document.createElement("div");
        f.className = "inr-field";
        const l = document.createElement("label");
        l.textContent = labelText;
        f.appendChild(l);
        f.appendChild(input);
        sheet.appendChild(f);
      }

      // ── Timestamps: finish rides carry datetime_ride (pickup) + arrival_datetime; a
      //    give-up has neither, so only render the inputs that exist in the body. Values
      //    are already "YYYY-MM-DDTHH:mm" (isoLocal), which is exactly datetime-local's format.
      let departureInput = null, arrivalInput = null;
      if (body.datetime_ride) {
        departureInput = document.createElement("input");
        departureInput.type = "datetime-local";
        departureInput.className = "inr-input";
        departureInput.value = body.datetime_ride;
        field(T("Picked up"), departureInput);
      }
      if (body.arrival_datetime) {
        arrivalInput = document.createElement("input");
        arrivalInput.type = "datetime-local";
        arrivalInput.className = "inr-input";
        arrivalInput.value = body.arrival_datetime;
        field(T("Arrived"), arrivalInput);
      }

      // ── Wait (minutes) ──
      const waitInput = document.createElement("input");
      waitInput.type = "number";
      waitInput.min = "0";
      waitInput.className = "inr-input";
      waitInput.value = body.wait || "0";
      field(T("Wait (minutes)"), waitInput);

      // ── Comment ──
      const textarea = document.createElement("textarea");
      textarea.className = "inr-sheet__textarea";
      textarea.value = body.comment || "";
      field(T("Comment (optional)"), textarea);

      // Read-only coordinates for reference.
      const coords = document.createElement("p");
      coords.className = "inr-sheet__sub";
      const hasDest = body.destination_lat !== "" && body.destination_lat != null;
      coords.textContent = T("From {from}", { from: Number(body.pickup_lat).toFixed(4) + ", " + Number(body.pickup_lon).toFixed(4) }) +
        (hasDest ? "  →  " + Number(body.destination_lat).toFixed(4) + ", " + Number(body.destination_lon).toFixed(4) : "");
      sheet.appendChild(coords);

      const errEl = document.createElement("p");
      errEl.className = "inr-outbox-row__err";
      errEl.style.display = "none";
      sheet.appendChild(errEl);

      // Dismissing (save, cancel, or scrim) returns to the list sheet.
      function close() {
        if (scrim.parentNode) scrim.parentNode.removeChild(scrim);
        if (sheet.parentNode) sheet.parentNode.removeChild(sheet);
        journeyUI._openDialog = null;
        outboxUI.openSheet();
      }

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "inr-big inr-big--green inr-sheet__save";
      saveBtn.innerHTML = '<i class="fa-solid fa-check"></i> ' + T("Save changes");
      saveBtn.addEventListener("click", function () {
        if (!rating && !(body.rate === "" || body.rate == null)) { errEl.textContent = T("Please choose a rating."); errEl.style.display = ""; return; }
        // Backend asserts arrival > departure when both present — validate here so an edit
        // can't push the item into a permanent 400.
        if (departureInput && arrivalInput && departureInput.value && arrivalInput.value &&
            arrivalInput.value <= departureInput.value) {
          errEl.textContent = T("Arrival must be after the pickup time."); errEl.style.display = ""; return;
        }
        body.rate = rating ? String(rating) : "";
        body.wait = String(Math.max(0, parseInt(waitInput.value, 10) || 0));
        body.comment = textarea.value.trim();
        if (departureInput) body.datetime_ride = departureInput.value;
        if (arrivalInput) body.arrival_datetime = arrivalInput.value;
        // Committing an edit resets a failed item to pending so the fix gets retried.
        outboxStore.update(item.id, { body: body, status: "pending", lastError: null });
        outboxUI.refresh();
        close();
        flushOutbox();
      });
      sheet.appendChild(saveBtn);

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "inr-sheet__more";
      cancelBtn.textContent = T("Cancel");
      cancelBtn.addEventListener("click", close);
      sheet.appendChild(cancelBtn);

      scrim.addEventListener("click", close);
      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      journeyUI._openDialog = { close };
    },
  };

  // ── raceBanner: announce a currently-running named race, if any ─────────────
  // races.py already ranks hitchhikers automatically by matching their logged rides
  // against a race's city-pair + date window (RACES.md) — no comment tag, no organizer
  // relay required for the standings themselves. The gap this closes is discovery:
  // nothing on the map tells someone hitchhiking through a live race's corridor that a
  // leaderboard exists for what they're doing right now, so the only way anyone finds
  // out is an organizer telling their group — a channel with a poor track record (ask
  // it to prompt logging every year, it doesn't happen). This reaches participants
  // directly instead, keyed off RACES.md's own dates, so it works for any future named
  // race added there with no further code change.
  //
  // Deliberately not geo-targeted (no GPS permission prompt for a low-stakes banner) —
  // it shows to every visitor during the race window, not just people near the route.
  // That's over-broad by design: the false-positive cost (someone not racing sees a
  // one-time dismissible dialog) is far lower than the false-negative cost (a racer
  // near the corridor never learns the leaderboard exists).
  const raceBanner = {
    _shownKey(title) { return "hmRaceBannerShown:" + title; },

    async check() {
      // Don't compete with an active journey or an already-open dialog — the in-ride
      // tracker's own prompts (soft login gate, stale-journey welcome back) take
      // priority over this.
      if (journeyStore.get() || journeyUI._openDialog) return;
      // Someone who opened a shared route link came for that route; a modal (with a
      // click-blocking scrim) on top of it is the wrong first impression. Return before
      // the shown-flag is set, so the banner still appears on their next normal visit.
      if (/(^|\/)dir\/-?\d/.test(location.pathname) || location.hash.slice(1).startsWith("dir/")) return;
      // #654: a first-time visitor straight from a search engine (5.6k google.com visitors
      // / 28 d, 96% bounce in 24 s) is looking at the map, not racing; a click-blocking
      // modal about someone else's event is their first impression. Racers arrive via the
      // app, the race page or links, not search. The shown-flag stays unset so a later
      // normal visit still gets the banner.
      if (/^https?:\/\/([a-z0-9-]+\.)*(google|bing|duckduckgo|ecosia|brave)\.[a-z.]+\//i.test(document.referrer || "")) return;
      // Outreach links (ESN sections, student unions, bench towns, French communes) are sent to
      // people who have never seen the map; the race modal would be the first thing they meet.
      // Same rule as the search-engine guard above: skip, shown-flag stays unset.
      if (/^(esn|asta|bench|fr)_/.test(window.hmLandingRef || "")) return;
      // #786: visitors coming from the wiki arrive for the page they were reading (a place,
      // the record-a-ride banner, the safety data); wiki refs are the largest human channel to
      // the map and the only one the guards above did not cover. `wiki-record-ride` always
      // skips; every other wiki visitor is split 50/50 (sticky) so the cost of the pledge taps
      // and leaderboard clicks the modal carries can be read against actions. The shown-flag
      // stays unset either way, so a later normal visit still gets the banner.
      const wikiRef = /^wiki/.test(window.hmLandingRef || "");
      const wikiReferrer = /^https?:\/\/([a-z0-9-]+\.)*hitchwiki\.org\//i.test(document.referrer || "")
        && !/^https?:\/\/maps\.hitchwiki\.org\//i.test(document.referrer || "");
      if (wikiRef || wikiReferrer) {
        if (/^wiki-record-ride/.test(window.hmLandingRef || "")) return;
        const wikiArm = (window.hmVariant || function (_n, v) { return v[0]; })("race-wiki-v1", ["skip", "show"]);
        try {
          if (!localStorage.getItem("hmRaceWikiArmSent")) {
            localStorage.setItem("hmRaceWikiArmSent", "1");
            hmTrack("race_wiki_arm", { arm: wikiArm });
          }
        } catch (e) {}
        if (wikiArm === "skip") return;
      }
      let races;
      try {
        const res = await fetch("/races.json");
        if (!res.ok) return;
        races = await res.json();
      } catch (e) { return; } // offline, blocked, or missing — never block the map over this
      if (!Array.isArray(races)) return;
      const now = Date.now();
      const running = races.filter(function (r) {
        if (!r.name) return false; // organizer-named events only, not open-ended "virtual races"
        const from = Date.parse(r.from), to = Date.parse(r.to);
        // `to` is a bare YYYY-MM-DD (parses as that day's UTC midnight); +24h covers
        // the whole final day so a race doesn't read as over at its own start-of-day.
        return from && to && now >= from && now <= to + 24 * 3600 * 1000;
      });
      if (!running.length) return;
      // One race per *event name*, in case it has several legs (Tramprennen has two
      // starting cities) — pick the first leg not yet shown; seen[] also blocks a
      // later leg of the same event once any leg has already been shown once.
      const seen = {};
      const race = running.find(function (r) {
        if (seen[r.name]) return false;
        seen[r.name] = true;
        // Blocked storage (SecurityError): no banner, since neither the shown-flag nor the 14-day cap
        // could be kept and it would reappear on every load. This threw unhandled before (#1800 read).
        try { return !localStorage.getItem(raceBanner._shownKey(r.title)); } catch (e) { return false; }
      });
      if (!race) return;
      // Maps-group report 2026-10-17: with several races running at once (Hengelo → Bochum,
      // Prague → Vienna, Riga → Tallinn) each page load showed the *next* race's modal, so a
      // person logging 20 rides met it on nearly every visit. One race modal per device per
      // 14 days; the shown-flag stays unset, so the remaining races still get their turn later.
      try {
        const last = Number(localStorage.getItem("hmRaceBannerLastMs")) || 0;
        if (Date.now() - last < 14 * 86400000) return;
      } catch (e) {}
      // #654 s3: a fresh direct visitor met this modal stacked on the cookie box (screenshot
      // 2026-10-12, 1280x800: map fully covered). Answer the cookie question first; if it is
      // still open after 30 s the banner is skipped and the shown-flag stays unset, so a
      // later visit gets it. Not waited for on task paths where the box never appears.
      if (window.hmVisitorConsent && !/^\/(ride|login|report-ride)/.test(location.pathname)) {
        for (let waited = 0; window.hmVisitorConsent.state() === "unset"; waited += 1) {
          if (waited >= 30) return;
          await new Promise(function (r) { setTimeout(r, 1000); });
        }
        if (journeyStore.get() || journeyUI._openDialog) return;
      }
      localStorage.setItem(raceBanner._shownKey(race.title), "1");
      try { localStorage.setItem("hmRaceBannerLastMs", String(Date.now())); } catch (e) {}
      // #519 s1 — the banner reaches people who are on the road right now, and a driver
      // pledge is one tap. A returning pledger (map.js shares this key) is neither
      // assigned nor counted: they'd inflate the denominator with people who cannot
      // click. English copy in both arms, so untranslated text cannot confound the read.
      let pledgeMade = false;
      try { pledgeMade = !!localStorage.getItem("hmDriverPledgeMade"); } catch (e) {}
      // EXP-652 rule (>=1% tap at n>=2,000) was met 2026-10-01 and still holds (110/8,217 shown,
      // 28 d to 10-13; leaderboard clicks per show were higher in the pledge arm, 2.3% vs 1.8%),
      // so every non-pledger now sees the button. "pledge-all" breaks the old arm series on purpose.
      const variant = pledgeMade ? "already-pledged" : "pledge-all";
      const withPledge = variant === "pledge-all";
      hmTrack("race_banner_shown", { race: race.name, variant: variant });
      if (withPledge) hmTrack("driver_pledge_shown", { surface: "race_banner" });
      const actions = [
        {
          label: T("See the leaderboard"),
          cls: "inr-go",
          onClick: function () {
            hmTrack("race_banner_leaderboard_clicked", { race: race.name, variant: variant });
            window.location.href = "/races";
          },
        },
      ];
      if (withPledge) {
        actions.push({
          label: T("I'll stop for a hitchhiker when I'm driving"),
          cls: "inr-grey",
          onClick: function () {
            hmTrack("driver_pledge_clicked", { surface: "race_banner" });
            try {
              localStorage.setItem("hmDriverPledgeMade", "1");
              localStorage.setItem("hmDriverPledgedAt", String(Date.now()));
              localStorage.setItem("hmDriverPledgeSurface", "race_banner");
            } catch (e) {}
            // The tap used to end in silence. Give it the same thank-you + bench link as the
            // other pledge surfaces (IDEAS #1183); deferred so the closing dialog cannot eat it.
            // IDEAS #1257: 50/50 on the second slot. "try" sends a warm sympathiser to the map
            // (spots near them); "ctrl" keeps the stats link (1/95 vs 9/95 clicks before).
            var tryArm = "ctrl";
            try {
              tryArm = localStorage.getItem("hmPledgeTryArm");
              if (tryArm !== "try" && tryArm !== "ctrl") {
                tryArm = Math.random() < 0.5 ? "try" : "ctrl";
                localStorage.setItem("hmPledgeTryArm", tryArm);
              }
            } catch (e) {}
            hmTrack("driver_pledge_thanks_shown", { arm: tryArm });
            setTimeout(function () {
              journeyUI.dialog({
                title: T("Pledge made — thank you."),
                centered: true,
                actions: [
                  {
                    label: T("Hitchhikers near you"),
                    cls: "inr-go",
                    onClick: function () {
                      // IDEAS #1540: same sticky 50/50 as map.js addPledgeStopsLink, for non-German UIs only.
                      const nonDe = !!window.__LANG__ && window.__LANG__ !== "de";
                      const destArm = nonDe ? (window.hmVariant || function (_n, v) { return v[0]; })("pledge-stops-dest-v1", ["bench", "map"]) : "de";
                      hmTrack("driver_pledge_stops_link_clicked", { surface: "race_banner", arm: destArm });
                      window.location.href = destArm === "map" ? "/?mapmode=hitchhikers&ref=pledge_race_banner" : "/mitfahrbank?ref=pledge_race_banner";
                    },
                  },
                  tryArm === "try"
                    ? {
                        label: T("Spots near you"),
                        cls: "inr-grey",
                        onClick: function () {
                          hmTrack("driver_pledge_try_link_clicked", { surface: "race_banner" });
                          window.location.href = "/?ref=pledge_try";
                        },
                      }
                    : {
                    label: T("Why drivers stopped"),
                    cls: "inr-grey",
                    onClick: function () {
                      hmTrack("driver_pledge_reasons_link_clicked", { surface: "race_banner" });
                      window.location.href = "/statistics/driver-reasons?ref=pledge_thanks";
                    },
                  },
                  typeof window.savePledgeReminder === "function"
                    ? {
                        label: T("Remind me in a week"),
                        cls: "inr-grey",
                        onClick: function () { window.savePledgeReminder("race_banner"); },
                      }
                    : null,
                  { label: T("Not now"), cls: "inr-grey", onClick: function () {} },
                ].filter(Boolean),
              });
            }, 50);
          },
        });
      }
      actions.push({ label: T("Not now"), cls: "inr-grey", onClick: function () {} });
      journeyUI.dialog({
        title: T("{name} is on right now", { name: race.name }),
        body: T(
          "Through {to}. Log your rides as you go and you'll show up automatically on the live leaderboard — no tag or special step needed. Mentioning \"{name}\" in your ride comment also helps us see how many racers are logging.",
          { to: race.to, name: race.name }
        ),
        centered: true,
        cancelButton: true,
        actions: actions,
      });
    },
  };

  // ── driverPledgeFollowup: a week after a driver pledge, ask if it happened (IDEAS #531) ──
  // The pledge (success overlay, race banner, spot sheet) is a one-tap commitment device
  // whose only instrument so far is the tap. This is the second act: one self-report
  // question, at most twice per device, never during a journey or over another dialog.
  // Pledges made before this shipped have no timestamp; they are stamped on first sight so
  // their week starts now rather than asking a person who pledged yesterday.
  const driverPledgeFollowup = {
    WAIT_MS: 7 * 86400000,
    MAX_ASKS: 3,

    check() {
      try {
        if (!localStorage.getItem("hmDriverPledgeMade")) return;
        if (localStorage.getItem("hmDriverFollowupDone")) return;
        const now = Date.now();
        const at = Number(localStorage.getItem("hmDriverPledgedAt"));
        if (!(at > 0)) { localStorage.setItem("hmDriverPledgedAt", String(now)); return; }
        const asks = Number(localStorage.getItem("hmDriverFollowupAsks")) || 0;
        const last = Number(localStorage.getItem("hmDriverFollowupLast")) || at;
        // IDEAS #1433: arriving from the pledge's own calendar reminder is the invited return visit.
        const viaReminder = typeof window !== "undefined" && window.hmLandingRef === "pledge_reminder" && now - at >= 3 * 86400000;
        if (asks >= driverPledgeFollowup.MAX_ASKS || (!viaReminder && now - last < driverPledgeFollowup.WAIT_MS)) return;
        if (journeyStore.get() || journeyUI._openDialog) return;
        // A shared route link is a visit with a purpose; don't put a modal on top of it.
        if (/(^|\/)dir\/-?\d/.test(location.pathname) || location.hash.slice(1).startsWith("dir/")) return;
        localStorage.setItem("hmDriverFollowupAsks", String(asks + 1));
        localStorage.setItem("hmDriverFollowupLast", String(now));
        const surface = localStorage.getItem("hmDriverPledgeSurface") || "unknown";
        const days = Math.floor((now - at) / 86400000);
        hmTrack("driver_pledge_followup_shown", { surface: surface, ask: asks + 1 });
        const answer = function (value) {
          return function () {
            // "Not yet" is not an answer to retire the question: re-ask after another week (up to MAX_ASKS).
            if (value === "yes") { try { localStorage.setItem("hmDriverFollowupDone", "1"); } catch (e) {} }
            hmTrack("driver_pledge_followup_answered", { answer: value, surface: surface, days: days, ask: asks + 1 });
            // IDEAS #1312: a driver who says "yes" is the best-placed person to tell another driver.
            // Native share sheet only (no fallback UI); the link carries ref=pledge-yes for attribution.
            if (value === "yes" && navigator.share) {
              try {
                navigator.share({ title: "Hitchwiki Maps", url: location.origin + "/?ref=pledge-yes" })
                  .then(function () { hmTrack("driver_pledge_followup_share", { ok: true }); })
                  .catch(function () { hmTrack("driver_pledge_followup_share", { ok: false }); });
                hmTrack("driver_pledge_followup_share_opened");
              } catch (e) { /* share is a bonus, never break the answer */ }
            }
          };
        };
        journeyUI.dialog({
          title: T("Have you stopped for a hitchhiker?"),
          body: T("You pledged to stop for a hitchhiker when you're driving. Has it happened yet?"),
          centered: true,
          cancelButton: true,
          actions: [
            { label: T("Yes, I have"), cls: "inr-go", onClick: answer("yes") },
            { label: T("Not yet"), cls: "inr-grey", onClick: answer("not_yet") },
          ],
          onClose: function (reason) {
            if (reason !== "button") hmTrack("driver_pledge_followup_dismissed", { surface: surface, ask: asks + 1 });
          },
        });
      } catch (e) { /* storage blocked — never break the map over a follow-up */ }
    },
  };

  // #821: a member who logged rides but has been quiet 180+ days gets one pledge ask
  // (driver side: they may be driving now). At most once per 30 days per device, never during
  // a journey, over another dialog, or on a shared route link. Skips existing pledgers.
  const lapsedPledge = {
    LAPSED_MS: 180 * 86400000,
    WAIT_MS: 30 * 86400000,

    check() {
      try {
        const iso = window.HM_LAST_RIDE_AT;
        if (!iso) return;
        const last = Date.parse(iso);
        const now = Date.now();
        if (!(last > 0) || now - last < lapsedPledge.LAPSED_MS) return;
        if (localStorage.getItem("hmDriverPledgeMade")) return;
        const shownAt = Number(localStorage.getItem("hmLapsedPledgeShown")) || 0;
        if (shownAt && now - shownAt < lapsedPledge.WAIT_MS) return;
        if (journeyStore.get() || journeyUI._openDialog) return;
        if (/(^|\/)dir\/-?\d/.test(location.pathname) || location.hash.slice(1).startsWith("dir/")) return;
        localStorage.setItem("hmLapsedPledgeShown", String(now));
        hmTrack("driver_pledge_shown", { surface: "lapsed_member" });
        journeyUI.dialog({
          title: T("Welcome back!"),
          body: T("Have you stopped for a hitchhiker?"),
          centered: true,
          cancelButton: true,
          actions: [
            { label: T("I'll stop for a hitchhiker when I'm driving"), cls: "inr-go", onClick: function () {
              try {
                localStorage.setItem("hmDriverPledgeMade", "1");
                localStorage.setItem("hmDriverPledgedAt", String(Date.now()));
                localStorage.setItem("hmDriverPledgeSurface", "lapsed_member");
              } catch (e) {}
              hmTrack("driver_pledge_clicked", { surface: "lapsed_member" });
            } },
            { label: T("Not now"), cls: "inr-grey", onClick: function () {} },
          ],
        });
      } catch (e) { /* storage blocked */ }
    },
  };

  // ── thinCoverageBanner: ask someone physically in a documented gap to write it ──
  // Till (hitchhiking-automation PR#27): "1 build geolocation" — trigger from the
  // visitor's real position, not a viewport pan (over-broad) and not a just-logged
  // ride (the cheaper design a prior run built; that patch stays unshipped).
  //
  // Does NOT request geolocation on page load when the permission is still "prompt"
  // — map.js's locate button is the only place that asks. On load we only reuse an
  // already-granted permission (returning visitors). A locate-button fix also
  // calls onFix() so a first-time grant still reaches this the moment they tap GPS.
  // 40 km radius around each place's real coordinate, not the 3° grid cell the
  // scoping research used for ranking (those labels don't bound the towns).
  // 2026-08-23: the 36 France/Poland/Latvia/Estonia/Romania/Moldova targets added
  // 2026-08-22 all went stale the same day -- this repo published wiki stubs for
  // every one of them a few hours later, so the "write this missing article"
  // banner was pointing GPS-triggered visitors at articles that already existed.
  // Re-verified each of the 36 live against the wiki API (all now exist, 0
  // false negatives) and replaced them with the only remaining candidates from
  // the same screening pass (research/hitchwiki-remaining-countries-screened-
  // 2026-08-22.json) that are still genuinely unwritten: Colombia/Ecuador/Moldova
  // towns with >=5 rides/50km (below that the town has ~no logged hitchhiker
  // traffic, so the GPS trigger would essentially never fire anyway). Egypt/
  // Pakistan/Tanzania entries in that same file stayed excluded -- 0-1
  // rides/50km, same reasoning. Before reusing a target list built by a
  // different run, re-check titles against the API; don't assume "found
  // missing" stays true past the run that found it.
  const THIN_COVERAGE_TARGETS = [
    {
      id: "dingle",
      lat: 52.1408, lon: -10.2687, radiusKm: 40,
      title: "Dingle",
      url: "https://hitchwiki.org/en/index.php?title=Dingle&action=edit",
    },
    {
      id: "lahinch",
      lat: 52.9321, lon: -9.3459, radiusKm: 40,
      title: "Lahinch",
      url: "https://hitchwiki.org/en/index.php?title=Lahinch&action=edit",
    },
    {
      id: "la-estrella",
      lat: 6.1576781, lon: -75.6433878, radiusKm: 40,
      title: "La Estrella",
      url: "https://hitchwiki.org/en/index.php?title=La_Estrella&action=edit",
    },
    {
      id: "puerto-lopez",
      lat: -1.5440814, lon: -80.744524, radiusKm: 40,
      title: "Puerto Lopez",
      url: "https://hitchwiki.org/en/index.php?title=Puerto_Lopez&action=edit",
    },
    {
      id: "rezina",
      lat: 47.7489209, lon: 28.9565739, radiusKm: 40,
      title: "Rezina",
      url: "https://hitchwiki.org/en/index.php?title=Rezina&action=edit",
    },
    {
      id: "santa-elena",
      lat: -2.1954593, lon: -80.5669167, radiusKm: 40,
      title: "Santa Elena",
      url: "https://hitchwiki.org/en/index.php?title=Santa_Elena&action=edit",
    },
    {
      id: "latacunga",
      lat: -0.9340311, lon: -78.6145758, radiusKm: 40,
      title: "Latacunga",
      url: "https://hitchwiki.org/en/index.php?title=Latacunga&action=edit",
    },
    {
      id: "puyo",
      lat: -1.4854777, lon: -77.9969666, radiusKm: 40,
      title: "Puyo",
      url: "https://hitchwiki.org/en/index.php?title=Puyo&action=edit",
    },
    {
      id: "zipaquirá",
      lat: 5.0234748, lon: -74.0039818, radiusKm: 40,
      title: "Zipaquirá",
      url: "https://hitchwiki.org/en/index.php?title=Zipaquir%C3%A1&action=edit",
    },
    {
      id: "arjona",
      lat: 10.2534632, lon: -75.3427213, radiusKm: 40,
      title: "Arjona",
      url: "https://hitchwiki.org/en/index.php?title=Arjona&action=edit",
    },
  ];

  function thinCoverageHaversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = function (d) { return (d * Math.PI) / 180; };
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function findThinCoverageTarget(lat, lon) {
    if (typeof lat !== "number" || typeof lon !== "number" || isNaN(lat) || isNaN(lon)) return null;
    let best = null;
    let bestDist = Infinity;
    THIN_COVERAGE_TARGETS.forEach(function (target) {
      const d = thinCoverageHaversineKm(lat, lon, target.lat, target.lon);
      if (d <= target.radiusKm && d < bestDist) {
        best = target;
        bestDist = d;
      }
    });
    return best;
  }

  const thinCoverageBanner = {
    _shownKey(id) { return "hmThinCoverageShown:" + id; },

    onFix(lat, lon) {
      if (journeyStore.get() || journeyUI._openDialog) return;
      const target = findThinCoverageTarget(lat, lon);
      if (!target) return;
      if (localStorage.getItem(thinCoverageBanner._shownKey(target.id))) return;
      localStorage.setItem(thinCoverageBanner._shownKey(target.id), "1");
      hmTrack("thin_coverage_nudge_shown", { target: target.id, trigger: "geolocation" });
      journeyUI.dialog({
        title: T("{place} has no Hitchwiki article yet", { place: target.title }),
        body: T(
          "You're near {place}. A few lines about how to hitch out of town helps the next person who stands here.",
          { place: target.title }
        ),
        centered: true,
        cancelButton: true,
        actions: [
          {
            label: T("Write about {place}", { place: target.title }),
            cls: "inr-go",
            onClick: function () {
              hmTrack("thin_coverage_nudge_clicked", { target: target.id, trigger: "geolocation" });
              window.open(target.url, "_blank", "noopener");
            },
          },
          { label: T("Not now"), cls: "inr-grey", onClick: function () {} },
        ],
      });
    },

    check() {
      if (journeyStore.get() || journeyUI._openDialog) return;
      if (!navigator.geolocation) return;
      const useGranted = function () {
        navigator.geolocation.getCurrentPosition(
          function (pos) {
            thinCoverageBanner.onFix(pos.coords.latitude, pos.coords.longitude);
          },
          function () { /* denied/timeout/unavailable — never alert, never block the map */ },
          { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
        );
      };
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: "geolocation" }).then(function (status) {
          if (status.state === "granted") useGranted();
        }).catch(function () { /* Permissions API can throw on some WebViews; skip */ });
        return;
      }
      // No Permissions API: don't call getCurrentPosition — that would prompt on load.
    },
  };

  window.inride = {
    journeyStore, journeyUI, journeyFlow, outboxStore, submitBody, flushOutbox, outboxUI, startLauncher,
    journeyLogStore, pendingTripStore, finalizeJourney, tryCreateTrip, rideFactsFromBody, raceBanner, driverPledgeFollowup,
    thinCoverageBanner,
  };

  // ── On-load init ─────────────────────────────────────────────────────────────

  const STALE_MS = 24 * 60 * 60 * 1000; // 24 h: threshold for "Welcome back" affordance

  // Determine the last-active timestamp for staleness detection.
  // waiting  → waitSegmentStartMs (current segment's anchor in localStorage)
  // paused   → approximate journey-start (now minus banked wait; no explicit pause-time stored)
  // in-ride  → gotRideMs (when the user boarded)
  function lastActiveMs(j) {
    if (j.state === "waiting") return j.waitSegmentStartMs || Date.now();
    if (j.state === "in-ride") return j.gotRideMs || Date.now();
    // paused: waitSegmentStartMs is null; derive from banked total as best available proxy
    return Date.now() - (j.waitAccumMs || 0);
  }

  // Rehydrate on load: restore the docked UI + timer for an in-progress journey.
  // Also complete a login round-trip (pendingStart) begun from the soft prompt.
  function initInride() {
    // Mount first and unconditionally: every early return below leaves a state in which
    // the launcher is either wanted (no journey) or hidden by CSS (journey active /
    // dialog open), so it must exist in the DOM before any of them can be taken.
    startLauncher.mount();

    // Complete the login round-trip: the "Log in" button stashed the chosen spot in
    // PENDING_KEY before redirecting; on return we pick it up and start the journey.
    // #1800 read: with storage blocked (Safari "block all cookies", Firefox cookies off) this read threw
    // SecurityError and aborted the whole init (js_error inride l.4133/4138, 5 events / 4 sessions in 28 d).
    let pend = null;
    try { pend = localStorage.getItem(PENDING_KEY); } catch (e) {}
    if (pend && window.IS_LOGGED_IN) {
      localStorage.removeItem(PENDING_KEY);
      // return is INSIDE the try so a malformed PENDING_KEY that throws falls through
      // to the store-resume path below instead of short-circuiting the whole init.
      try {
        const p = JSON.parse(pend);
        // EXP-1404: the login now returns to the map; record whether the saved spot was still fresh.
        const fresh = typeof p.at === "number" && Date.now() - p.at < 2 * 3600 * 1000;
        hmTrack("journey_login_resume", { outcome: fresh ? "resumed" : "stale" });
        journeyFlow.beginWithCoHitchers({ lat: p.lat, lon: p.lon }, startSource(p.source));
        return;
      } catch (e) {}
    } else if (pend) {
      // Returned still anonymous (login cancelled, failed, or the new account is still
      // awaiting approval). #795: this used to delete the chosen spot and record nothing,
      // so everyone who chose "Log in" and came back logged out lost their journey
      // silently. Keep the spot for two hours and offer the anonymous start again.
      localStorage.removeItem(PENDING_KEY);
      try {
        const p = JSON.parse(pend);
        const fresh = typeof p.at === "number" && Date.now() - p.at < 2 * 3600 * 1000;
        const ok = typeof p.lat === "number" && typeof p.lon === "number";
        hmTrack("journey_login_return", { outcome: fresh && ok && !journeyStore.get() ? "offered" : "dropped" });
        if (fresh && ok && !journeyStore.get()) {
          const src = startSource(p.source);
          journeyUI.dialog({
            title: T("Track your rides?"),
            centered: true,
            actions: [{
              label: T("Continue anonymously"),
              cls: "inr-go",
              onClick: () => {
                hmTrack("journey_login_return_outcome", { outcome: "anonymous" });
                journeyFlow.beginWithCoHitchers({ lat: p.lat, lon: p.lon }, src);
              },
            }],
          });
        }
      } catch (e) {}
    }

    // Non-blocking load of score weights and driver-info choices so the in-ride sheet
    // can render and score synchronously once the user reaches the demographics step.
    loadDemographicData();

    // Non-blocking; the check itself skips out if a journey is already active or
    // another dialog is already open, so call order relative to the rest of this
    // function doesn't matter. Thin-coverage waits for the race banner's fetch so
    // the two dialogs never race; thinCoverageBanner.check also no-ops if a
    // dialog opened in the meantime.
    seedDeviceLocation();
    raceBanner.check().then(function () {
      thinCoverageBanner.check();
      // Later than the thin-coverage geolocation fix could land, and re-guarded inside, so
      // it only ever appears when nothing else has claimed the screen.
      setTimeout(driverPledgeFollowup.check, 6000);
      setTimeout(lapsedPledge.check, 7000);
    });

    const j = journeyStore.get();
    if (!j) return;

    // #820: a journey restored on page load (a locked phone reloads the PWA between legs).
    // Once per load, only for journeys under 24 h old; the stale path has its own events.
    const ageMs = Date.now() - lastActiveMs(j);
    if (ageMs <= STALE_MS) {
      hmTrack("journey_rehydrated", {
        state: j.state,
        age: ageMs < 3600000 ? "lt1h" : ageMs < 6 * 3600000 ? "1to6h" : "6to24h",
        first: j.firstJourney ? "yes" : "no",
      });
    }

    // #1818: does a restored *waiting* journey sit where it started? A phone that has
    // moved >5 km from the waiting pin most likely got a ride nobody logged; that splits
    // the low first-ride rate into "silence" vs "no ride". Uses only a fix the page
    // already has without prompting (seedDeviceLocation above is granted-only, map.js
    // locationfound likewise); sends a distance bucket, never coordinates. Once per load.
    if (ageMs <= STALE_MS && j.state === "waiting" && j.pickup) {
      rehydrateGeo.watch(j, ageMs);
    }

    // Old-journey affordance: if the current segment's anchor is > 24 h old, offer
    // Resume (restore as-is) or Discard before drawing the timer and dock, so the
    // user isn't silently dropped into a stale journey after overnight or longer.
    // #1276: first-timer reopening a waiting journey 1-24 h old gets the same dialog, A/B
    // (sticky "return_outcome_ask": none = control). Existing strings only; own event.
    const raEligible = ageMs > 3600000 && ageMs <= STALE_MS && j.firstJourney && j.state === "waiting";
    if (raEligible && !j.returnAskArm) {
      j.returnAskArm = (window.hmVariant || function (_n, v) { return v[0]; })("return_outcome_ask", ["none", "ask"]);
      journeyStore.set(j);
      hmTrack("journey_return_ask_assigned", { arm: j.returnAskArm });
    }
    const returnAsk = raEligible && j.returnAskArm === "ask";
    if (ageMs > STALE_MS || returnAsk) {
      // #613: this dialog used to be a silent exit (Resume or throw the journey away, no way
      // to say "I did get a ride", nothing tracked). Log-a-past-ride seeds the /ride form
      // with the stored pickup spot, then drops the stale timer.
      const staleTrack = function (action) {
        hmTrack(returnAsk ? "journey_return_ask" : "journey_stale_prompt",
          { action: action, state: j.state, age_h: Math.round((Date.now() - lastActiveMs(j)) / 3600000), first: j.firstJourney ? "yes" : "no" });
      };
      staleTrack("shown");
      journeyUI.dialog({
        title: T("Welcome back!"),
        body: returnAsk ? "" : T("You have a hitching journey from more than 24 hours ago. Continue where you left off?"),
        actions: [
          {
            label: T("Log a past ride"), cls: "inr-go",
            onClick: function () {
              staleTrack("log_past");
              if (j.pickup) {
                sessionStorage.setItem("rideFormData", JSON.stringify({
                  pickup_lat: j.pickup.lat, pickup_lon: j.pickup.lon, destination_lat: "", destination_lon: "",
                }));
              }
              hmTrack("add_ride_clicked", { source: returnAsk ? "return-ask" : "stale-journey" });
              journeyFlow.discard();
              window.location.href = "/ride";
            },
          },
          { label: T("Resume"),  cls: "inr-ghost", onClick: function () { staleTrack("resume"); journeyUI.render(j); } },
          { label: T("Discard"), cls: "inr-grey",    onClick: function () { staleTrack("discard"); journeyFlow.discard(); } },
        ],
      });
      return;
    }

    journeyUI.render(j); // waiting | paused | in-ride
  }

  // Periodic flush while items are pending. Self-clearing so an empty outbox costs no
  // timer. Idempotent — safe to call repeatedly (won't stack intervals). This REASSIGNS
  // the stub declared near the capture flows (which needed to call it before this point).
  let outboxTimer = null;
  startOutboxTimer = function () {
    if (outboxTimer) return;
    outboxTimer = setInterval(function () {
      if (!outboxStore.pending().length) { clearInterval(outboxTimer); outboxTimer = null; return; }
      flushOutbox();
    }, 30000);
  };

  // Reconnect → drain immediately (don't wait for the interval), and retry a trip whose
  // POST itself was what failed (its rides may already be uploaded).
  window.addEventListener("online", function () { flushOutbox(); tryCreateTrip(); });

  // On load: restore the chip and, if a previous session left queued rides, flush + tick.
  // #621: rides rejected before the server accepted same-minute arrival (maps#305) sit
  // as "failed" and are never auto-retried. Re-queue them once; the server now nudges.
  function recoverSameMinuteRejects() {
    try {
      if (localStorage.getItem("inride.recovered621")) return;
      localStorage.setItem("inride.recovered621", "1");
      outboxStore.get().forEach(function (it) {
        if (it.status === "failed" && /Arrival time must be later/.test(it.lastError || "")) {
          outboxStore.update(it.id, { status: "pending", recovered: true, lastError: "" });
        }
      });
    } catch (e) {}
  }

  function initOutbox() {
    recoverSameMinuteRejects();
    outboxUI.refresh();
    if (outboxStore.pending().length) { flushOutbox(); startOutboxTimer(); }
    // A journey finished on a previous visit may still owe its trip — either its rides
    // were queued then, or the grouping POST never got through.
    tryCreateTrip();
  }

  // Run only after Leaflet's window.map is ready — _renderInRide places a Leaflet marker
  // and needs the map instance to exist first. Poll at 100 ms; interval clears itself.
  if (window.map) { initInride(); initOutbox(); }
  else { const t = setInterval(function () { if (window.map) { clearInterval(t); initInride(); initOutbox(); } }, 100); }
})();
