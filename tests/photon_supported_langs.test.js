// photon.komoot.io accepts only lang=default|de|en|fr; anything else is HTTP 400
// ("Language is not supported"), so every search on that UI fails. 2026-11-30: lang=it
// had been sent from the Italian UI since 2026-10-05.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const OK = new Set(['default', 'de', 'en', 'fr']);
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) { if (!/vendor|node_modules/.test(f)) walk(p); }
    else if (/\.(js|html)$/.test(f) && !/\.min\./.test(f)) files.push(p);
  }
})(path.join(__dirname, '..', 'hitch'));
let checked = 0;
for (const p of files) {
  const src = fs.readFileSync(p, 'utf8');
  if (!/photon/i.test(src)) continue;
  // language allow-lists that pick the Photon lang: ["de", "fr", ...].includes(
  for (const m of src.matchAll(/\[((?:\s*["'][a-z]{2}["']\s*,?)+)\]\.includes\(/g)) {
    const langs = m[1].match(/[a-z]{2}/g);
    if (!langs.includes('de') && !langs.includes('fr')) continue;
    checked++;
    for (const l of langs) assert(OK.has(l), `${path.relative(process.cwd(), p)}: Photon does not support lang=${l}`);
  }
  for (const m of src.matchAll(/photon\.komoot\.io\/[^`'"]*lang=([a-z]+)/g)) {
    checked++;
    assert(OK.has(m[1]), `${p}: literal lang=${m[1]} is not supported by Photon`);
  }
}
assert(checked >= 5, `expected >=5 Photon lang sites, found ${checked}`);
console.log(`photon langs ok (${checked} sites)`);
