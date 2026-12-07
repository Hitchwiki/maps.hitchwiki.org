const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const JS = fs.readFileSync(path.join(__dirname, "..", "hitch", "static", "map.js"), "utf8");
const HTML = fs.readFileSync(path.join(__dirname, "..", "hitch", "templates", "map.html"), "utf8");
const MACRO = fs.readFileSync(
  path.join(__dirname, "..", "hitch", "templates", "_feedback_widget.html"),
  "utf8",
);

// #254: the map used to link out to a Google Form (0 responses ever). It now
// carries an inline free-text field, rendered by the feedback_widget() macro in
// several places, whose answer rides an analytics event AND POSTs to /log-feedback.

test("every dead Google Form link is gone", () => {
  assert.doesNotMatch(HTML, /docs\.google\.com\/forms/);
  assert.doesNotMatch(HTML, /success-feedback-link|signup-prompt-feedback-link/);
  assert.doesNotMatch(JS, /feedback_link_clicked/);
});

test("the macro is class-based, caps the note, and has an optional email field", () => {
  assert.match(MACRO, /\{% macro feedback_widget\(source, prompt, allow_email=false, dismissible=false\) %\}/);
  assert.match(MACRO, /class="map-feedback"[\s\S]*data-source="\{\{ source \}\}"/);
  assert.match(MACRO, /class="map-feedback-text"[\s\S]*maxlength="500"/);
  assert.match(MACRO, /\{% if allow_email %\}[\s\S]*type="email"[\s\S]*class="map-feedback-email"/);
  assert.match(MACRO, /\{% if dismissible %\}[\s\S]*map-feedback-dismiss/);
  assert.doesNotMatch(MACRO, /id="map-feedback/);
});

test("the widget is rendered in the three placements", () => {
  assert.match(HTML, /feedback_widget\("success-overlay",.*allow_email=\(not is_logged_in\)\)/);
  assert.match(HTML, /feedback_widget\("signup-prompt",.*allow_email=true\)/);
  assert.match(HTML, /id="ambient-feedback-wrap" hidden/);
  assert.match(HTML, /class="enjoy-prompt"/);
});

test("setupMapFeedback wires one instance by root element and tracks open/submit", () => {
  assert.match(JS, /function setupMapFeedback\(root, source\)/);
  assert.match(JS, /root\.querySelector\("\.map-feedback-text"\)/);
  assert.match(JS, /hmTrack\("map_feedback_opened", \{ source: source \}\)/);
  assert.match(JS, /hmTrack\("map_feedback_submitted", \{ source: source, chars: note\.length, text: note, has_email: !!addr \}\)/);
  assert.match(JS, /text\.value\.trim\(\)\.slice\(0, 500\)/);
  assert.match(JS, /postMapFeedback\(source, note, addr\)/);
});

test("the note is posted to /log-feedback via sendBeacon", () => {
  const body = JS.slice(JS.indexOf("function postMapFeedback"), JS.indexOf("function maybeShowAmbientFeedback"));
  assert.match(body, /navigator\.sendBeacon\("\/log-feedback"/);
});

test("the widget resets its state each time it is set up", () => {
  const body = JS.slice(JS.indexOf("function setupMapFeedback"), JS.indexOf("function postMapFeedback"));
  assert.match(body, /text\.value = "";/);
  assert.match(body, /thanks\.hidden = true;/);
  assert.match(body, /if \(!root\) return;/);
});

test("the ambient popup is sampled, cooled down, and fired after a real action", () => {
  const body = JS.slice(
    JS.indexOf("function maybeShowAmbientFeedback"),
    JS.indexOf("function maybeShowAmbientFeedback") + 900,
  );
  assert.match(body, /Math\.random\(\) >= AMBIENT_FEEDBACK_CHANCE/);
  assert.match(body, /AMBIENT_FEEDBACK_COOLDOWN_MS/);
  assert.match(JS, /maybeShowAmbientFeedback\("spot-opened"\)/);
});

// Till, 2026-12-07: the ambient popup asks "do you enjoy using it?" first (Yeah /
// Not really), then "what bothers you most?", and only then offers a text box.
test("the ambient popup asks the one-tap question and the follow-up", () => {
  const wrap = HTML.slice(HTML.indexOf('<div id="ambient-feedback-wrap"'), HTML.indexOf('<div id="success-overlay"'));
  assert.match(wrap, /data-answer="yes"/);
  assert.match(wrap, /data-answer="no"/);
  assert.match(wrap, /What bothers you most\?/);
  for (const r of ["spots", "outdated", "buggy", "confusing", "other"]) assert.match(wrap, new RegExp(`data-reason="${r}"`));
  assert.match(wrap, /\{% if not is_logged_in %\}[\s\S]*map-feedback-email/);
});

// Drive setupEnjoyPrompt against a tiny fake DOM: enough to check the step order,
// the events, and the /log-feedback source a typed note is filed under.
function fakeEnjoyDom(reasons) {
  const el = (props) => Object.assign({ hidden: false, dataset: {}, onclick: null, focus() {} }, props);
  const steps = { ask: el({ dataset: { step: "ask" } }), reason: el({ dataset: { step: "reason" }, hidden: true }), text: el({ dataset: { step: "text" }, hidden: true }) };
  const forYes = el({ dataset: { for: "yes" }, hidden: true });
  const forNo = el({ dataset: { for: "no" }, hidden: true });
  steps.text.querySelectorAll = () => [forYes, forNo];
  const answers = ["yes", "no"].map((a) => el({ dataset: { answer: a } }));
  const reasonBtns = reasons.map((r) => el({ dataset: { reason: r } }));
  const parts = { text: el({ value: "" }), send: el({}), thanks: el({ hidden: true }), dismiss: el({}) };
  const root = {
    querySelector: (sel) => ({ ".map-feedback-text": parts.text, ".map-feedback-email": null, ".map-feedback-send": parts.send, ".map-feedback-thanks": parts.thanks, ".map-feedback-dismiss": parts.dismiss })[sel],
    querySelectorAll: (sel) => ({ ".enjoy-step": Object.values(steps), "[data-answer]": answers, "[data-reason]": reasonBtns })[sel] || [],
  };
  const wrap = el({ querySelector: (sel) => (sel === ".enjoy-prompt" ? root : null) });
  return { wrap, steps, forYes, forNo, answers, reasonBtns, parts };
}

function loadEnjoy() {
  const start = JS.indexOf("function setupEnjoyPrompt");
  const end = JS.indexOf("\n}\n", start) + 3;
  const tracked = [];
  const posted = [];
  const fn = new Function("hmTrack", "postMapFeedback", "setTimeout", JS.slice(start, end) + "; return setupEnjoyPrompt;")(
    (name, data) => tracked.push([name, data]),
    (source, text, email) => posted.push([source, text, email]),
    (f) => f(),
  );
  return { fn, tracked, posted };
}

test("Not really -> reason -> note is filed under its answer and reason", () => {
  const { fn, tracked, posted } = loadEnjoy();
  const d = fakeEnjoyDom(["spots", "buggy"]);
  fn(d.wrap, "spot-opened");
  assert.strictEqual(d.steps.ask.hidden, false);
  d.answers[1].onclick();
  assert.strictEqual(d.steps.reason.hidden, false);
  assert.strictEqual(d.steps.ask.hidden, true);
  d.reasonBtns[1].onclick();
  assert.strictEqual(d.steps.text.hidden, false);
  assert.strictEqual(d.forNo.hidden, false);
  assert.strictEqual(d.forYes.hidden, true);
  d.parts.text.value = "  map freezes on my phone  ";
  d.parts.send.onclick();
  assert.deepStrictEqual(posted, [["ambient-enjoy-no-buggy", "map freezes on my phone", ""]]);
  assert.deepStrictEqual(tracked.map((t) => t[0]), ["map_enjoy_answered", "map_enjoy_reason", "map_feedback_submitted"]);
  assert.strictEqual(d.parts.thanks.hidden, false);
  assert.strictEqual(d.wrap.hidden, true);
});

test("Yeah goes straight to the optional note; empty notes are not sent; dismiss is tracked by step", () => {
  const { fn, tracked, posted } = loadEnjoy();
  const d = fakeEnjoyDom(["spots"]);
  fn(d.wrap, "spot-opened");
  d.answers[0].onclick();
  assert.strictEqual(d.steps.text.hidden, false);
  assert.strictEqual(d.forYes.hidden, false);
  d.parts.send.onclick();
  assert.deepStrictEqual(posted, []);
  d.parts.dismiss.onclick();
  assert.deepStrictEqual(tracked.at(-1), ["map_enjoy_dismissed", { step: "text", answer: "yes" }]);
  assert.strictEqual(d.wrap.hidden, true);
});
