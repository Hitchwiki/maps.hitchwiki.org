// #1738: the spot pane's "Hitchhiking law in <state>" block for US spots --
// loadSpotStateLaw (map.js) finds the state article's Law/Legality section on
// Hitchwiki and quotes it. map.js can't be require()d, so slice the block out
// and eval it with stubs, the same trick tests/spot_access_hint.test.js uses.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "hitch", "static", "map.js"), "utf8");

function load({ sections, wikitext, marker = "m", active = ["m"] }) {
  const start = SOURCE.indexOf("const US_STATE_WIKI_TITLE_ALIASES");
  const end = SOURCE.indexOf("// Open the country info sheet");
  assert.ok(start !== -1 && end > start, "state-law block moved or was removed");
  const fetched = [];
  const tracked = [];
  const fetch = async (url) => {
    fetched.push(url);
    const body = url.includes("prop=sections")
      ? sections === null ? {} : { parse: { title: decodeURIComponent(url.split("&page=")[1]), sections } }
      : { parse: { wikitext: { "*": wikitext } } };
    return { json: async () => body };
  };
  const stubs = {
    fetch,
    tr: (s, vars = {}) => s.replace(/\{(\w+)\}/g, (_, k) => vars[k]),
    escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    countryWikiApi: (title, params) => "https://hitchwiki.org/en/api.php?x=1" + params + "&page=" + encodeURIComponent(title),
    countryWikiLink: (t) => "https://hitchwiki.org/en/" + t.replace(/ /g, "_"),
    renderCountryWikitext: (w) => (w ? `<p>${w}</p>` : ""),
    substituteWikiPageName: (w) => w,
    hmTrack: (name, props) => tracked.push([name, props]),
    $$: () => null,
    active,
  };
  const names = Object.keys(stubs);
  const factory = new Function(...names, `${SOURCE.slice(start, end)}\nreturn loadSpotStateLaw;`);
  const fn = factory(...names.map((n) => stubs[n]));
  const container = { innerHTML: "", hidden: true };
  return { run: (state) => fn(marker, container, state), container, fetched, tracked };
}

test("quotes the Law section and links to it", async () => {
  const t = load({ sections: [{ toclevel: 1, line: "Law", index: "3", anchor: "Law" }], wikitext: "Legal on ramps." });
  await t.run("Oregon");
  assert.equal(t.container.hidden, false);
  assert.match(t.container.innerHTML, /Hitchhiking law in Oregon/);
  assert.match(t.container.innerHTML, /Legal on ramps\./);
  assert.match(t.container.innerHTML, /href="https:\/\/hitchwiki.org\/en\/Oregon#Law"/);
  assert.ok(t.fetched[1].includes("section=3"));
  assert.deepEqual(t.tracked, [["state_legality_shown", { state: "Oregon" }]]);
});

test("accepts 'Legality of Hitchhiking' and uses the state title alias", async () => {
  const t = load({
    sections: [{ toclevel: 1, line: "Legality of Hitchhiking", index: "1", anchor: "Legality_of_Hitchhiking" }],
    wikitext: "Prohibited on the Thruway.",
  });
  await t.run("New York");
  assert.ok(t.fetched[0].endsWith("&page=New%20York%20State"));
  assert.match(t.container.innerHTML, /Prohibited on the Thruway/);
});

test("renders nothing when the article has no law section", async () => {
  const t = load({ sections: [{ toclevel: 1, line: "Cities", index: "1" }], wikitext: "x" });
  await t.run("Ohio");
  assert.equal(t.container.hidden, true);
  assert.equal(t.container.innerHTML, "");
  assert.deepEqual(t.tracked, []);
});

test("does not write into a pane that moved on to another spot", async () => {
  const t = load({ sections: [{ toclevel: 1, line: "Law", index: "2" }], wikitext: "y", active: ["other"] });
  await t.run("Utah");
  assert.equal(t.container.innerHTML, "");
});

test("a second-level 'Law' subheading does not count", async () => {
  const t = load({ sections: [{ toclevel: 2, line: "Law", index: "4" }], wikitext: "z" });
  await t.run("Iowa");
  assert.equal(t.container.innerHTML, "");
});
