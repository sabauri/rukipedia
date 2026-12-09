const VERSION = "2.5.0";
const SCOPE = self.registration.scope;
const SHELL = "rukipedia-shell-" + VERSION;
const DATA = "rukipedia-catalog-2.0.0";
const ARTICLES = "rukipedia-articles-2.0.0";
const APPEARANCE = "rukipedia-appearance";
const FILES = [
    "index.html", "app.css", "app.js", "recommendations.js", "wiki.js", "topics.json",
    "app.webmanifest", "assets/purify.es.mjs", "assets/icon-192.png", "assets/icon-512.png", "catalog.json.gz",
].map(path => new URL(path, SCOPE).href);
const INDEX = new URL("index.html", SCOPE).href;
const LEGACY_DATA = new URL("smoldata.json", SCOPE).href;
const MANIFEST = new URL("app.webmanifest", SCOPE).href;
const MOBILE_ARTICLE_PATH = "/api/rest_v1/page/mobile-html/";
const MANIFEST_THEME = new URL("manifest-theme", SCOPE).href;
let manifestUpdate = Promise.resolve();

self.addEventListener("install", event => {
    event.waitUntil((async () => {
        await (await caches.open(SHELL)).addAll(FILES.map(url => new Request(url, { cache: "reload" })));
        await self.skipWaiting();
    })());
});

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const keep = [SHELL, DATA, ARTICLES, APPEARANCE];
        const names = await caches.keys();
        await Promise.all(names.filter(name => name.startsWith("rukipedia-") && !keep.includes(name))
            .map(name => caches.delete(name)));
        await self.clients.claim();
    })());
});

self.addEventListener("message", event => {
    const { type, color } = event.data || {};
    if (type !== "manifest-theme" || typeof color !== "string" || !/^#[\da-f]{6}$/i.test(color)) return;
    manifestUpdate = manifestUpdate.catch(() => {}).then(async () => {
        const cache = await caches.open(APPEARANCE);
        await cache.put(MANIFEST_THEME, new Response(color));
        event.source?.postMessage({ type, color });
    });
    event.waitUntil(manifestUpdate);
});

async function cachedFirst(key, name, request = key) {
    const cache = await caches.open(name);
    const cached = await cache.match(key);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok) await cache.put(key, response.clone()).catch(() => {});
    return response;
}

async function cacheArticle(request, mobile = false) {
    const cache = await caches.open(ARTICLES);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (!response.ok) return response;
    const valid = mobile ? response.headers.get("Content-Type")?.includes("text/html")
        : (await response.clone().json().catch(() => null))?.parse?.text;
    if (valid) {
        try {
            await cache.put(request, response.clone());
            const keys = await cache.keys();
            await Promise.all(keys.slice(0, Math.max(0, keys.length - 30)).map(key => cache.delete(key)));
        } catch { }
    }
    return response;
}

async function themedManifest(request) {
    const response = await cachedFirst(MANIFEST, SHELL, request);
    const theme = await caches.match(MANIFEST_THEME, { cacheName: APPEARANCE });
    if (!response.ok || !theme) return response;
    const manifest = await response.json();
    manifest.theme_color = manifest.background_color = await theme.text();
    return Response.json(manifest, {
        headers: { "Content-Type": "application/manifest+json", "Cache-Control": "no-store" },
    });
}

self.addEventListener("fetch", event => {
    const request = event.request;
    if (request.method !== "GET") return;
    const url = new URL(request.url);
    if (request.mode === "navigate" && (url.origin + url.pathname === SCOPE || url.origin + url.pathname === INDEX)) {
        event.respondWith(cachedFirst(INDEX, SHELL, request));
    } else if (url.href === MANIFEST) {
        event.respondWith(themedManifest(request));
    } else if (FILES.includes(url.href)) {
        event.respondWith(cachedFirst(url.href, SHELL, request));
    } else if (url.href === LEGACY_DATA) {
        event.respondWith(cachedFirst(LEGACY_DATA, DATA, request));
    } else if (url.origin === "https://ru.wikipedia.org" && url.pathname.startsWith(MOBILE_ARTICLE_PATH)) {
        event.respondWith(cacheArticle(request, true));
    } else if (url.origin === "https://ru.wikipedia.org" && url.pathname === "/w/api.php" &&
               url.searchParams.get("action") === "parse" && url.searchParams.has("page")) {
        event.respondWith(cacheArticle(request));
    }
});
