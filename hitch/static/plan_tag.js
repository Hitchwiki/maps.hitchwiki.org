// #1820: tag a past-ride submit with whether a route plan preceded it on this device.
// Same buckets as inride.js planToRoadTag (EXP-1331): plan s (<6 h) / d (<14 d) / none,
// pd = pickup to nearest planned stop, dd = drop-off to the plan's destination.
// Buckets only; no coordinates leave the device.
(function (root) {
  function bucket(km) {
    return km < 0.3 ? "lt03" : km < 2 ? "lt2" : km < 20 ? "lt20" : "far";
  }
  function km(a, b) {
    const R = Math.PI / 180;
    const dx = (b[1] - a[1]) * Math.cos(a[0] * R), dy = b[0] - a[0];
    return Math.sqrt(dx * dx + dy * dy) * 111.2;
  }
  function ok(pt) {
    return Array.isArray(pt) && pt.length >= 2 && isFinite(pt[0]) && isFinite(pt[1]);
  }
  // pickup, dest: [lat, lon] or null.
  function hmPlanTag(pickup, dest, store, now) {
    const none = { plan: "none", pd: "na", dd: "na" };
    try {
      store = store || root.localStorage;
      const rec = JSON.parse(store.getItem("hmLastRoute") || "null");
      if (!rec || !isFinite(rec.ts)) return none;
      const age = (now || Date.now()) - rec.ts;
      if (age < 0 || age > 14 * 86400000) return none;
      const out = { plan: age < 6 * 3600000 ? "s" : "d", pd: "na", dd: "na" };
      const spots = Array.isArray(rec.spots) ? rec.spots.filter(ok) : [];
      if (spots.length && ok(pickup)) {
        out.pd = bucket(Math.min.apply(null, spots.map(function (s) { return km(pickup, s); })));
      }
      if (ok(rec.to) && ok(dest)) out.dd = bucket(km(dest, rec.to));
      return out;
    } catch (e) { return none; }
  }
  root.hmPlanTag = hmPlanTag;
  if (typeof module !== "undefined" && module.exports) module.exports = hmPlanTag;
})(typeof window !== "undefined" ? window : globalThis);
