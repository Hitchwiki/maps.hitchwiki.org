const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync(__dirname + '/../hitch/static/routing.js', 'utf8');
assert(/L\.Control\.Geocoder\.photon\(\{ geocodingQueryParams: \{ lang: \["de", "fr", "it"\]\.includes\(window\.__LANG__\) \? window\.__LANG__ : "en" \} \}\)/.test(src), 'planner geocoder sends lang, en fallback (#1794)');
assert(!/Geocoder\.photon\(\)/.test(src), 'no bare photon() left');
