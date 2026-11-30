// IDEAS #1257/#1185: the pledge thank-you second slot is "Spots near you" for everyone;
// the "Why drivers stopped" link was removed after EXP-1185's kill (2 clicks in 28 d).
const fs = require("fs"), assert = require("assert");
const s = fs.readFileSync(__dirname + "/../hitch/static/inride.js", "utf8");
assert(s.includes('driver_pledge_thanks_shown'));
assert(s.includes('/?ref=pledge_try'));
assert(!s.includes('/statistics/driver-reasons?ref=pledge_thanks'), "stats link removed");
assert(!s.includes('driver_pledge_reasons_link_clicked'), "stats link event removed");
assert(!s.includes('Math.random() < 0.5 ? "try" : "ctrl"'), "no 50/50 split left");
console.log("pledge_try_arm ok");
