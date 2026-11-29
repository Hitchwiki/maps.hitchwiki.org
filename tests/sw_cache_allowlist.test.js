// #1684: once the worker is live, its network-first put() must not keep per-user pages,
// GET actions or arbitrary third-party responses on a possibly shared phone.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "hitch", "static", "sw.js"), "utf8");

function run(url, response, destination = "document") {
  const puts = [];
  const listeners = {};
  const cache = { put: async (k) => { puts.push(k); }, match: async () => undefined };
  const self = { addEventListener: (n, fn) => { listeners[n] = fn; }, location: { hostname: "maps.hitchwiki.org" } };
  new Function("self", "caches", "fetch", `${SOURCE}\n return arguments;`)(
    self, { open: async () => cache }, async () => response);
  let responded;
  listeners.fetch({ request: { method: "GET", url, destination }, respondWith: (p) => { responded = p; } });
  // NEVER_CACHE downloads skip respondWith entirely, so nothing can be stored.
  return responded ? responded.then(() => puts) : Promise.resolve(puts);
}

const ok = () => { const r = { ok: true, status: 200, clone: () => r }; return r; };

test("public map pages and static files are cached", async () => {
  assert.deepStrictEqual(await run("https://maps.hitchwiki.org/?ref=x", ok()), ["https://maps.hitchwiki.org/"]);
  assert.strictEqual((await run("https://maps.hitchwiki.org/de/spot/1.5_2.5", ok())).length, 1);
  assert.strictEqual((await run("https://maps.hitchwiki.org/static/map.js?v=3", ok(), "script")).length, 1);
  assert.strictEqual((await run("https://maps.hitchwiki.org/spots.core.json", ok(), "")).length, 1);
  assert.strictEqual((await run("https://unpkg.com/leaflet@1.9.4/dist/leaflet.js", ok(), "script")).length, 1);
});

test("private pages, GET actions and beacons are not cached", async () => {
  for (const p of ["/me", "/me.json", "/me/rides.json", "/messages/bob", "/de/messages", "/notifications",
                   "/my-rides", "/edit-user", "/follow/bob", "/like-ride/abc", "/claim-ride/abc",
                   "/logout", "/login", "/log-route-request?x=1", "/pending_rides.json",
                   "/search_usernames?q=a", "/push/subscribe", "/insights/bob", "/user"]) {
    assert.deepStrictEqual(await run("https://maps.hitchwiki.org" + p, ok(), ""), [], p);
  }
});

test("errors and unknown third parties are not cached", async () => {
  const bad = { ok: false, status: 500, clone: () => bad };
  assert.deepStrictEqual(await run("https://maps.hitchwiki.org/", bad), []);
  assert.deepStrictEqual(await run("https://router.project-osrm.org/route/v1/driving/1,2", ok(), ""), []);
  assert.deepStrictEqual(await run("https://photon.komoot.io/api/?q=a", ok(), ""), []);
});

test("public paths that share a prefix with private ones still cache", async () => {
  for (const p of ["/mitfahrbank", "/races", "/leaderboard", "/recent", "/users.json", "/statistics"]) {
    assert.strictEqual((await run("https://maps.hitchwiki.org" + p, ok())).length, 1, p);
  }
});

test("map.js reports sw_ready once per device", () => {
  const m = fs.readFileSync(path.join(__dirname, "..", "hitch", "static", "map.js"), "utf8");
  assert.ok(m.includes('navigator.serviceWorker.ready.then'));
  assert.ok(m.includes('hmTrack("sw_ready"'));
  assert.ok(m.includes('hmSwReadyTracked'));
});
