// #1799: every hmTrack event carries the UI language (from <html lang>), read per call;
// an explicit per-event `lang` still wins.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const SRC = fs.readFileSync(path.join(__dirname, "../hitch/templates/base.html"), "utf8");
const body = SRC.match(/function tagged\(data, name\) \{[\s\S]*?return out;\s*\}/)[0];

function make(htmlLang) {
  const document = { documentElement: { lang: htmlLang } };
  return new Function("document", "SURFACE", "AUTO", "ARRIVAL", "ARRIVAL_EVENTS",
    body + "; return tagged;")(document, "web", "n", "", {});
}

test("tagged() adds the page language", () => {
  assert.strictEqual(make("pl")({ km: 3 }, "route_searched").lang, "pl");
});

test("missing <html lang> falls back to en", () => {
  assert.strictEqual(make("")(null, "x").lang, "en");
});

test("a per-event lang overrides the page language", () => {
  assert.strictEqual(make("de")({ lang: "fr" }, "consent_shown").lang, "fr");
});

test("base.html sets <html lang> from the UI language", () => {
  assert.match(SRC, /<html lang="\{\{ page_lang or g\.lang \}\}"/);
});
