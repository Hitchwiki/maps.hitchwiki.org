// Consent dialog must not open over the route planner's results sheet.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/../hitch/static/visitor_consent.js", "utf8");

test("routeResultsOpen checks the visible routing sheet's options", () => {
  const m = src.match(/function routeResultsOpen\(\) \{[\s\S]*?\n  \}/);
  assert.ok(m, "routeResultsOpen defined");
  let sel = null;
  const document = { querySelector: (s) => { sel = s; return {}; } };
  const fn = new Function("document", m[0] + "; return routeResultsOpen;")(document);
  assert.strictEqual(fn(), true);
  assert.strictEqual(sel, ".sidebar.routing.visible .rp-options");
});

test("showWhenIdle waits while route results are open", () => {
  const m = src.match(/function showWhenIdle\(\) \{[\s\S]*?\n  \}/);
  assert.ok(/routeResultsOpen\(\)/.test(m[0]));
});

test("routing.js still renders .rp-options inside .sidebar.routing", () => {
  const r = fs.readFileSync(__dirname + "/../hitch/static/routing.js", "utf8");
  assert.ok(r.includes('document.querySelector(".sidebar.routing")'));
  assert.ok(r.includes('class="rp-options"') || r.includes("rp-options"));
});
