// #1822: a ride-form submit near a planned stop queues the after-trip route ask, once per plan.
const fs = require("fs"), assert = require("assert");
const html = fs.readFileSync(__dirname + "/../hitch/templates/ride_form.html", "utf8");
const r = fs.readFileSync(__dirname + "/../hitch/static/routing.js", "utf8");
assert(/hmPt\.plan !== 'none' && \/\^lt\/\.test\(hmPt\.pd\)/.test(html));
assert(/localStorage\.getItem\('hmTripAsked'\) !== String\(hmR\.ts\)/.test(html));
assert(/src: 'form'/.test(html));
assert(/route_trip_ask_shown", \{ legs: rec\.legs \|\| 0, src: rec\.src === "form" \? "form" : "journey" \}/.test(r));
console.log("ride_form_trip_ask ok");
