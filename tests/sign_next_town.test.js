// #1407: multi-ride routes put the first drop-off town on the sign, final destination beneath.
const fs = require("fs"), assert = require("assert");
const s = fs.readFileSync(__dirname + "/../hitch/static/routing.js", "utf8");
assert(/carLegs\.length < 2/.test(s), "single-ride routes keep the final-destination sign");
assert(/openSign\(source, i, town, \{ final: fin, ll: c \}\)/.test(s));
assert(/openNearSign\("route", i\)/.test(s), "route list uses the shared near-town sign");
assert(/RJ\.routes\.length\) \{ openNearSign\(source, RJ\.highlight \|\| 0\)/.test(s), "#1806: waiting pill gets the near town too");
assert(/name: opts\.final \? "next" : "final"/.test(s), "sign_opened carries which name");
assert(/localSignName\(name, opts\.ll\)/.test(s), "local-script lookup uses the town's point");
console.log("ok sign_next_town");
