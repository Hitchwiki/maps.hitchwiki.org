// #1818: journey_rehydrated_geo sends a km bucket only once a no-prompt fix exists.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/../hitch/static/inride.js", "utf8");

function grab(re) { const m = src.match(re); assert.ok(m, String(re)); return m[0]; }
const bucketFn = grab(/function startDistBucket\(p\) \{[\s\S]*?\n  \}/);
const geoObj = grab(/const rehydrateGeo = \{[\s\S]*?\n  \};/);

function load(win) {
  const events = [], timers = [];
  const env = new Function("window", "hmTrack", "setTimeout",
    bucketFn + "\n" + geoObj + "\nreturn rehydrateGeo;")(win, (n, p) => events.push([n, p]), (f) => timers.push(f));
  return { geo: env, events, timers };
}

test("no fix -> retries, never sends coordinates or an event", () => {
  const win = {};
  const { geo, events, timers } = load(win);
  geo.watch({ pickup: { lat: 52.5, lon: 13.4 }, firstJourney: true }, 7200000);
  for (let i = 0; i < 20 && timers.length; i++) timers.shift()();
  assert.strictEqual(events.length, 0);
});

test("fix arrives later -> one bucketed event", () => {
  const win = {};
  const { geo, events, timers } = load(win);
  const j = { pickup: { lat: 52.5, lon: 13.4 }, firstJourney: true };
  geo.watch(j, 7200000);
  win.hmDeviceLatLng = { lat: 52.6, lon: 13.4 }; // ~11 km north
  timers.shift()();
  geo.watch(j, 7200000);
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(events[0], ["journey_rehydrated_geo", { km: "5to50", first: "yes", age: "1to6h" }]);
  assert.ok(!JSON.stringify(events).includes("52."), "no coordinates in the payload");
});

test("only for restored waiting journeys", () => {
  assert.ok(/j\.state === "waiting" && j\.pickup\) \{\s*rehydrateGeo\.watch/.test(src));
});
