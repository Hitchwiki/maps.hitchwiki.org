const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "hitch", "static", "inride.js"), "utf8");

// #1817: on "Track your rides?" the anonymous path is the primary (first, green)
// action and login the secondary (grey) one. A logged-in return that resumed the
// journey fired 0 times in 28 days, so the green "Log in" only cost journeys.
function promptActions() {
  const start = SOURCE.indexOf('title: T("Track your rides?")');
  assert.ok(start > -1, "could not locate the track prompt");
  const end = SOURCE.indexOf("onClose:", start);
  return SOURCE.slice(start, end);
}

test("Continue anonymously comes first and is the green button", () => {
  const block = promptActions();
  const anon = block.indexOf('label: T("Continue anonymously")');
  const login = block.indexOf('label: T("Log in")');
  assert.ok(anon > -1 && login > -1);
  assert.ok(anon < login, "anonymous must be listed before login");
  assert.match(block.slice(anon, login), /cls: "inr-go"/);
  assert.match(block.slice(login), /cls: "inr-grey"/);
});

test("both handlers and their analytics events are unchanged", () => {
  const block = promptActions();
  assert.match(block, /outcome: "anonymous" \}\);\s*journeyFlow\.beginWithCoHitchers\(p, source\);/);
  assert.match(block, /outcome: "login" \}\)/);
  assert.match(block, /window\.location\.href = "\/login\?next=\/"/);
});
