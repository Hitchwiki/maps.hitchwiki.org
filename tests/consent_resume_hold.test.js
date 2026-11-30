// #1819: consent dialog waits (bounded) while the resume chip / "I went" row is shown.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/../hitch/static/visitor_consent.js", "utf8");

function load(present, now) {
  const m = src.match(/var RESUME_HOLD_MS = \d+;[\s\S]*?function resumeAskOpen\(\) \{[\s\S]*?\n  \}/);
  assert.ok(m, "resumeAskOpen defined");
  const document = { querySelector: (s) => { assert.strictEqual(s, ".rp-resume-chip, .rp-went-row"); return present.v ? {} : null; } };
  const DateStub = { now: () => now.v };
  return new Function("document", "Date", m[0] + "; return resumeAskOpen;")(document, DateStub);
}

test("holds while the chip is present, then gives up after the cap", () => {
  const present = { v: true }, now = { v: 1000 };
  const fn = load(present, now);
  assert.strictEqual(fn(), true);
  now.v += 44000; assert.strictEqual(fn(), true);
  now.v += 2000; assert.strictEqual(fn(), false);
});

test("no hold when neither element is on the page", () => {
  const fn = load({ v: false }, { v: 0 });
  assert.strictEqual(fn(), false);
});

test("showWhenIdle consults resumeAskOpen, and routing.js still uses these class names", () => {
  const m = src.match(/function showWhenIdle\(\) \{[\s\S]*?\n  \}/);
  assert.ok(/resumeAskOpen\(\)/.test(m[0]));
  const r = fs.readFileSync(__dirname + "/../hitch/static/routing.js", "utf8");
  assert.ok(r.includes('"rp-resume-chip"') && r.includes('"rp-went-row"'));
});
