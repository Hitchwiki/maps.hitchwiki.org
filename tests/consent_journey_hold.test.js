// #1814: the consent dialog waits while a journey is live instead of covering the dock.
const assert = require("assert");
const fs = require("fs");
const src = fs.readFileSync("hitch/static/visitor_consent.js", "utf8");
const fnSrc = src.slice(src.indexOf("function journeyActive()"), src.indexOf("function showWhenIdle()"));
function run(stored) {
  const store = { "inride.journey": stored };
  const localStorage = { getItem: (k) => (k in store ? store[k] : null) };
  return new Function("localStorage", fnSrc + "; return journeyActive();")(localStorage);
}
const now = Date.now();
assert.strictEqual(run(undefined), false, "no journey");
assert.strictEqual(run("{bad"), false, "corrupt json");
assert.strictEqual(run(JSON.stringify({ state: "waiting", waitSegmentStartMs: now - 600000 })), true, "waiting");
assert.strictEqual(run(JSON.stringify({ state: "in-ride", gotRideMs: now - 600000 })), true, "in ride");
assert.strictEqual(run(JSON.stringify({ state: "paused" })), false, "paused");
assert.strictEqual(run(JSON.stringify({ state: "waiting", waitSegmentStartMs: now - 25 * 3600000 })), false, "stale");
assert(/overlayOpen\(\) \|\| spotPaneOpen\(\) \|\| journeyActive\(\)/.test(src), "hold wired into showWhenIdle");
console.log("consent_journey_hold ok");
