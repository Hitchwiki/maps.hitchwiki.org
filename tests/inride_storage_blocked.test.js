// #1800: initInride must survive blocked storage (SecurityError on localStorage access).
const fs = require("fs"), assert = require("assert");
const s = fs.readFileSync(__dirname + "/../hitch/static/inride.js", "utf8");
const i = s.indexOf("function initInride()");
const body = s.slice(i, i + 1500);
assert(/try \{ pend = localStorage\.getItem\(PENDING_KEY\); \} catch \(e\) \{\}/.test(body), "pending-spot read is guarded");
assert(!/const pend = localStorage\.getItem/.test(body), "no unguarded read left at the top of init");
assert(/try \{ return !localStorage\.getItem\(raceBanner\._shownKey\(r\.title\)\); \} catch \(e\) \{ return false; \}/.test(s), "race banner shown-flag read is guarded");
console.log("ok inride_storage_blocked");
