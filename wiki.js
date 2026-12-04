import DOMPurify from "./assets/purify.es.mjs";

const WIKI = "https://ru.wikipedia.org";
const API = WIKI + "/w/api.php";
const articleCache = new Map();

const originPrefix = /^(?:(?:от|из|с|через|калька с|мн\. ч\.|ед\. ч\.)\s+)+/iu;
const languageAbbreviation = /^(?:(?:др|древн|ст|церк)\.[\s‐‑–-]*)?(?:лат|греч|англ|итал|франц|фр|нем|исп|испан|порт|нидерл|голл|араб|евр|ивр|санскр|кит|яп|япон|перс|тур|рус|слав|арм|пол|укр|старофр|кор|швед|норв)\.(?=\s|[:,—]|$)/iu;
const languageName = /^(?:древнегреческ|древнееврейск|старофранцузск|латинск|греческ|английск|французск|немецк|арабск)(?:ого|ой|ом)\s/iu;
const originPhrase = /^(?:букв\.|буквально|дословно|(?:происходит|произошло|образовано) от)(?=\s|[:—]|$)/iu;
const contextAfterOrigin = /[,;]\s*(?=(?:\d{1,2}\s+[а-яё]+\s+)?(?:[12]\d{3})\b|(?:в миру|при рождении|настоящее имя)\s*[—–:])/iu;

function isWordOrigin(note) {
    const qualifier = originPrefix.exec(note)?.[0] || "";
    const term = note.slice(qualifier.length);
    return languageAbbreviation.test(term) || originPhrase.test(term) ||
        (qualifier.length > 0 && languageName.test(term));
}

export function articlePreview(text) {
    let preview = "";
    let cursor = 0;
    let start = 0;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === "(") {
            if (depth++ === 0) start = i;
        } else if (text[i] === ")" && depth > 0 && --depth === 0) {
            const note = text.slice(start + 1, i).trim();
            if (!isWordOrigin(note)) continue;
            const context = contextAfterOrigin.exec(note);
            preview += text.slice(cursor, start);
            if (context) preview += "(" + note.slice(context.index + context[0].length) + ")";
            cursor = i + 1;
        }
    }
    const truncatedOrigin = depth > 0 && isWordOrigin(text.slice(start + 1).trimStart());
    if (!cursor && !truncatedOrigin) return text;
    return (preview + text.slice(cursor, truncatedOrigin ? start : text.length))
        .replace(/ {2,}/g, " ").replace(/ +([,.;:!?])/g, "$1").trim();
}

export function wikiLink(title) {
    return WIKI + "/wiki/" + encodeURIComponent(title.replaceAll(" ", "_"));
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function wikiDestination(href) {
    const url = new URL(href, WIKI + "/wiki/");
    if (url.origin !== WIKI) return null;
    const raw = url.pathname.startsWith("/wiki/") ? safeDecode(url.pathname.slice(6))
        : url.pathname === "/w/index.php" && [...url.searchParams.keys()].every(key => key === "title")
            ? url.searchParams.get("title") || "" : "";
    const title = raw.replaceAll("_", " ");
    if (!title || /^(?:википедия|wikipedia|файл|file|изображение|категория|category|справка|help|обсуждение[^:]*|talk|портал|portal|шаблон|template|служебная|special|участник|user|модуль|module|медиа|media|timedtext|mediawiki|draft|черновик|en|commons):/i.test(title)) return null;
    return { title, section: safeDecode(url.hash.slice(1)) };
}

async function request(params, signal) {
    const url = API + "?" + new URLSearchParams({ format: "json", formatversion: 2, origin: "*", ...params });
    const timer = AbortSignal.timeout?.(16000);
    if (!signal) signal = timer;
    else if (timer && AbortSignal.any) signal = AbortSignal.any([signal, timer]);
    const response = await fetch(url, { signal, credentials: "omit" });
    if (!response.ok) throw new Error("Wikipedia HTTP " + response.status);
    const result = await response.json();
    if (result.error) throw new Error(result.error.code);
    return result;
}

export async function searchWiki(query, { signal, offset = 0, browse = false } = {}) {
    const result = await request({
        action: "query", generator: "search", gsrsearch: query, gsrnamespace: 0,
        gsrlimit: 16, gsroffset: offset, ...(browse ? { gsrsort: "incoming_links_desc" } : {}),
        prop: "extracts|pageimages|pageprops|categories", exintro: 1, explaintext: 1,
        exchars: 600, exlimit: 16, piprop: "thumbnail", pithumbsize: 640, clshow: "!hidden", cllimit: 100,
    }, signal);
    const pages = result.query?.pages || [];
    return pages.filter(page => !Object.hasOwn(page.pageprops || {}, "disambiguation"))
        .sort((a, b) => a.index - b.index)
        .map(page => [page.title, page.pageid, page.extract || "", null,
            (page.categories || []).map(category => category.title.split(":").slice(1).join(":")), [],
            [], page.thumbnail?.source]);
}

export async function fetchThumbnails(ids) {
    const data = await request({
        action: "query", pageids: ids.join("|"), prop: "pageimages",
        piprop: "thumbnail", pithumbsize: 640, pilimit: ids.length,
    });
    return new Map((data.query?.pages || []).map(page => [page.pageid, wikimediaImage(page.thumbnail?.source)]));
}

export async function fetchArticle(title, signal) {
    if (articleCache.has(title)) return articleCache.get(title);
    const { parse } = await request({
        action: "parse", page: title, prop: "text|sections|revid", redirects: 1,
        disableeditsection: 1, disabletoc: 1,
    }, signal);
    if (!parse?.text) throw new Error("Empty article");
    articleCache.set(title, parse);
    if (articleCache.size > 12) articleCache.delete(articleCache.keys().next().value);
    return parse;
}

export function wikimediaImage(source) {
    try {
        const url = new URL(source, WIKI + "/");
        if (url.protocol === "https:" && (
            ["upload.wikimedia.org", "thumb.wikimedia.org"].includes(url.hostname)
            || (url.origin === WIKI && url.pathname.startsWith("/static/"))
        )) return url.href;
    } catch { }
    return "";
}

export function formatArticle(article) {
    const fragment = DOMPurify.sanitize(article.text, {
        USE_PROFILES: { html: true, mathMl: true },
        RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: ["style", "form", "input", "button", "audio", "video", "source", "iframe", "noscript", "link"],
        FORBID_ATTR: ["style", "srcset", "ping", "download", "autofocus", "poster", "background", "action", "formaction", "popover"],
        ALLOW_DATA_ATTR: false,
    });
    fragment.querySelectorAll(".mw-editsection,.mw-empty-elt,.navbox,.metadata,.noprint:not(.hatnote),.ambox,.shortdescription,.mw-indicators").forEach(element => element.remove());
    for (const formula of fragment.querySelectorAll(".mwe-math-element")) {
        if (formula.querySelector("math")) formula.querySelectorAll("img").forEach(image => image.remove());
    }
    for (const image of fragment.querySelectorAll("img")) {
        const source = wikimediaImage(image.getAttribute("src"));
        if (!source) {
            image.remove();
            continue;
        }
        image.src = source;
        image.loading = "lazy";
        image.decoding = "async";
    }
    fragment.querySelectorAll("figure:has(figcaption):not(:has(img, table, math))").forEach(figure => figure.remove());
    for (const link of fragment.querySelectorAll("a[href]")) {
        const href = link.getAttribute("href");
        if (href.startsWith("#")) continue;
        let url;
        try {
            url = new URL(href, wikiLink(article.title));
        } catch {
            link.removeAttribute("href");
            continue;
        }
        if (!["https:", "http:", "mailto:"].includes(url.protocol)) {
            link.removeAttribute("href");
            continue;
        }
        link.href = url.href;
        if (wikiDestination(url.href)) continue;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
    }
    for (const table of fragment.querySelectorAll("table:not(table table)")) {
        const wrapper = document.createElement("div");
        wrapper.className = "table-scroll";
        wrapper.tabIndex = 0;
        wrapper.setAttribute("role", "region");
        wrapper.setAttribute("aria-label", table.querySelector("caption")?.textContent.trim() || "Таблица");
        table.replaceWith(wrapper);
        wrapper.append(table);
    }
    return fragment;
}
