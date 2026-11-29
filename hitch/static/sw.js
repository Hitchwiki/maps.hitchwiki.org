// Choose a cache name
const cacheName = 'hitchhiking-map-v1';
// List the files to precache
const TWM = 'https://tinyworldmap.com/dist/tiny-world-all-10000.json';
const precacheResources = ['/', '/light.html', '/static/icon.png', '/favicon.ico', 'https://a.tile.openstreetmap.org/0/0/0.png'];
const REGEXP = /tile\.openstreetmap\.org\/(?<z>\d+)\/(?<x>\d+)\/(?<y>\d+)/
// Downloads that must bypass the cache entirely — see the fetch handler.
const NEVER_CACHE = /\/(spots\.gpx|me\/rides\.(gpx|json))(\?|$)/
const TILESIZE = 256
// What the offline copy may keep (#1684). The worker was dormant until the TWM install fix,
// so the put() below had never run in production; switching it on must not store per-user
// pages or account actions on a possibly shared phone. Never cached: logged-in views, GET
// actions (follow, like, claim, delete...), beacons and username lookups. Cross-origin
// responses are cached only for the CDN scripts the map page loads.
const PRIVATE_PATH = /^(\/[a-z]{2})?\/(me|me\.json|messages|notifications|my-rides|dashboard|insights|edit-user|edit-trip|delete-|accept-|reject-|claim-|like-ride|follow|unfollow|push|log-|login|logout|register|user$|api\/invite-code|pending_rides|is_username_used|search_usernames|ride-image|auto-trip|create-trip|save-trip|report-|comment-ride)/
const CDN_HOSTS = ['unpkg.com', 'cdn.jsdelivr.net']

function shouldCache(request, response) {
    if (!response || response.ok === false || response.status === 206) return false
    let url
    try { url = new URL(request.url) } catch (e) { return false }
    if (url.hostname !== self.location.hostname)
        return CDN_HOSTS.includes(url.hostname)
    return !PRIVATE_PATH.test(url.pathname)
}
// A roadside signal that connects but never answers is worse than no signal: a
// bare fetch() has no timeout, so the page hangs indefinitely instead of falling
// back to the copy already in the cache. Race every network read against this.
const NET_TIMEOUT_MS = 4000

function fetchWithTimeout(request, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('network timeout')), ms)
        fetch(request).then(
            (r) => { clearTimeout(timer); resolve(r) },
            (e) => { clearTimeout(timer); reject(e) }
        )
    })
}

// When the service worker is installing, open the cache and add the precache resources to it
self.addEventListener('install', (event) => {
    console.log('Service worker install event!');
    // addAll is all-or-nothing: tinyworldmap.com (TWM) no longer resolves, and one failed URL
    // made the whole install fail, so this worker never became active. Precache the
    // essentials atomically and TWM best-effort (offline tile fallback only).
    event.waitUntil(caches.open(cacheName).then(async (cache) => {
        await cache.addAll(precacheResources);
        await cache.add(TWM).catch(() => {});
    }));
});

function drawPlaces(tile, coords, places, opts) {
    var ctx = tile.getContext('2d');

    if (!places.path2ds)
        places.path2ds = places.paths.map(p => [new Path2D(p[0]), p[1]])

    let vwidth = 800, vheight = 800

    var size = {x: tile.width, y: tile.height};
    let margin1 = 2/size.x, margin2 = 35/size.x, margin3 = 50/size.x, N = Math.pow(2, coords.z);

    let lbound = coords.x / N, rbound = lbound + 1/N, tbound = coords.y / N, bbound = tbound + 1/N

    ctx.fillStyle = opts.backgroundColor || (places.path2ds.length ? "#aad3df" : 'white')
    ctx.fillRect(0, 0, size.x, size.y)

    ctx.translate(-size.x*coords.x, -size.x*coords.y)
    ctx.scale(size.x*N/vwidth,size.y*N/vheight)
    ctx.strokeStyle = opts.borderColor || 'black'
    ctx.fillStyle = opts.borderFillColor || 'white'
    ctx.lineWidth = 2/N

    for (let [p, bounds] of places.path2ds) {
        if (!(bounds[0] > rbound || bounds[2] < lbound || bounds[1] > bbound || bounds[3] < tbound)) {
            ctx.fill(p)
            ctx.stroke(p)
        }
    }

    ctx.resetTransform()

    let dotColor = opts.dotColor || (places.path2ds.length ? "transparent" : "red")
    ctx.fillStyle = dotColor

    if (dotColor != 'transparent')
        for (let [yc, xc, name, zoom] of places.cities) {
            let y = yc * N - coords.y, x = xc * N - coords.x
            if (y > -margin1 && y < 1+margin1 && x > -margin1 && x < 1+margin1) {
                let xS = size.x * x, yS = size.y * y
                ctx.fillRect(xS-1,yS-1,2,2)
            }
        }

    ctx.strokeStyle = opts.textStrokeColor || 'rgba(255,255,255,.9)'
    ctx.lineWidth = 4
    ctx.textAlign = 'center'
    ctx.fillStyle = opts.textColor || "black";
    ctx.font = opts.cityFont || '12px Arial, Helvetica, Ubuntu, sans-serif'
    ctx.lineJoin = 'round'

    for (let [yc, xc, name, zoom] of places.cities) {
        if (zoom > coords.z) continue

        let y = yc * N - coords.y, x = xc * N - coords.x
        if (y > -margin2 && y < 1+margin2 && x > -margin2 && x < 1+margin2) {
            let xS = size.x * x, yS = size.y * y
            ctx.strokeText(name, xS, yS, 70)
            ctx.fillText(name, xS, yS, 70)
        }
    }

    ctx.font = opts.countryFont || 'bold 14px Arial, Helvetica, Ubuntu, sans-serif'

    for (let [yc, xc, name, zoom] of places.countries) {
        if (zoom > coords.z || coords.z > 8) continue

        let y = yc * N - coords.y, x = xc * N - coords.x
        if (y > -margin3 && y < 1+margin3 && x > -margin3 && x < 1+margin3) {
            let xS = size.x * x, yS = size.y * y
            ctx.strokeText(name, xS, yS, 100)
            ctx.fillText(name, xS, yS, 100)
        }
    }

    return tile;
}


let places

async function handleTileRequest(request, match) {
    let cache = await caches.open(cacheName)
    // Go to the network first
    try {
        let response = await fetchWithTimeout(request.url, NET_TIMEOUT_MS)
        if (!response.ok) throw new Error('No 200')
        return response
    }
    // If the network is unavailable (or too slow), create a replacement tile locally
    catch(e) {
        try {
            places = places || await (await cache.match(TWM)).json()
            const canvas = new OffscreenCanvas(TILESIZE, TILESIZE)
            let coords = {x: +match.groups.x, y: +match.groups.y, z: +match.groups.z}

            drawPlaces(canvas, coords, places, {})

            let blob = await canvas.convertToBlob({type: 'image/png'})

            const headers = new Headers()
            headers.set('content-type', blob.type)
            headers.set('content-length', blob.size)
            headers.set('access-control-allow-origin', '*')

            return new Response(blob, {headers: headers})
        }
        catch (e) {
            console.log(e)
        }
    }
}

self.addEventListener('fetch', (event) => {
    if (event.request.method != 'GET')
        return

    // File downloads never go through the cache. /spots.gpx is several MB, and storing
    // it would push the map data and tiles this cache exists for towards the origin's
    // storage quota; the /me/ exports are private ride data that must not sit in a
    // shared browser's cache after a logout. Not calling respondWith leaves the request
    // to the browser, which is exactly the behaviour we want here.
    if (NEVER_CACHE.test(event.request.url))
        return

    let match = REGEXP.exec(event.request.url)

    if (event.request.destination === 'image' && match) {
        event.respondWith(handleTileRequest(event.request, match))
    }
    else {
        // Cache key for a URL: everything that doesn't change the response body
        // is normalised away, so all spots share one cached copy of the map.
        function stripQuery(url) {
            const urlObject = new URL(url);
            if (urlObject.hostname !== self.location.hostname)
                return url
            urlObject.search = ''; // Remove query parameters
            // /spot/<lat>_<lon> renders the exact same map template as "/" (the
            // spot is opened client-side), so don't cache one copy per spot.
            // Same for /dir/<from>/<to>: only its OpenGraph tags differ, and those
            // are read by crawlers, which don't run the service worker.
            // Same for /country/<name>: the sheet is filled client-side, so only
            // the OpenGraph tags differ and crawlers don't run the service worker.
            // The optional leading /<lang> is the language mirror every route is also
            // served under (31 two-letter codes). It is kept, not stripped: those pages
            // differ from the English one in every translated string, so collapsing
            // /fi/spot/<id> onto "/" would serve a Finnish visitor the English map.
            const langAndPath = /^(\/[a-z]{2})?(\/.*)$/.exec(urlObject.pathname);
            const lang = (langAndPath && langAndPath[1]) || '';
            const path = (langAndPath && langAndPath[2]) || urlObject.pathname;
            if (/^\/spot\/-?\d+\.\d+_-?\d+\.\d+\/?$/.test(path) ||
                /^\/country\/[^/]+\/?$/.test(path) ||
                /^\/dir\/-?\d+(\.\d+)?,-?\d+(\.\d+)?\/-?\d+(\.\d+)?,-?\d+(\.\d+)?\/?$/.test(path))
                // Trailing slash: the language root is served (and so cached) as
                // "/mn/", and a key of "/mn" would miss that copy offline.
                urlObject.pathname = lang ? lang + '/' : '/';
            return urlObject.toString();
        }

        // Open the cache
        event.respondWith(caches.open(cacheName).then(async (cache) => {
            const strippedUrl = stripQuery(event.request.url);
            // Go to the network first, but don't wait forever for it.
            try {
                const fetchedResponse = await fetchWithTimeout(event.request, NET_TIMEOUT_MS);
                // IMPORTANT: Tell the service worker what not to cache
                if (!['image', 'video', 'audio'].includes(event.request.destination) &&
                    shouldCache(event.request, fetchedResponse)) {
                    cache.put(strippedUrl, fetchedResponse.clone()).catch(() => {});
                }
                return fetchedResponse;
            } catch (e) {
                // Network was unavailable or too slow — serve the cached copy if we
                // have one, otherwise fall back to an untimed fetch so a genuinely
                // slow-but-working connection still eventually loads an uncached page.
                const cached = await cache.match(strippedUrl);
                return cached || fetch(event.request);
            }
        }));
    }
});

// Web Push (#292): shows the alert the server sends. Payload is JSON {title, body, url};
// the body is always an existing in-app Notification's text, never copy written for push.
self.addEventListener('push', (event) => {
    let data = {}
    try { data = event.data ? event.data.json() : {} } catch (e) { data = {} }
    if (!data.title) return
    event.waitUntil(self.registration.showNotification(data.title, {
        body: data.body || '',
        icon: '/static/logo_192.png',
        data: { url: data.url || '/' },
    }))
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const url = (event.notification.data && event.notification.data.url) || '/'
    event.waitUntil(clients.openWindow(url))
})
