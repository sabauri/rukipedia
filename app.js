import { Recommendations, adjustInterest, migrateScores, normalize, prepareArticle } from "./recommendations.js";
import { articlePreview, fetchArticle, fetchThumbnails, formatArticle, searchWiki, wikiDestination, wikiLink, wikimediaImage } from "./wiki.js";

const $ = id => document.getElementById(id);
const SETTINGS_KEY = "xikipedia-settings";
const PROFILE_PREFIX = "xikipedia-profile-";
const MAX_HISTORY = 5000;
const topicIcons = {
    philosophy: "M12 6C8 3 5 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-2-1-5-2-9 1Zm0 0v14",
    economics: "M4 20v-6h4v6H4Zm6 0V9h4v11h-4Zm6 0V4h4v16h-4Z",
    literature: "M4 6l8-3 8 3-8 3-8-3Zm0 5 8 3 8-3m-16 5 8 3 8-3",
    society: "M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8 0a2.5 2.5 0 1 0 0-5m-13 13v-2a5 5 0 0 1 10 0v2H3Zm13 0h5v-2a4 4 0 0 0-4-4",
};
const settings = {
    storeData: true, onlineFeed: true, profile: "default", profiles: ["default"],
    theme: "theme-auto", palette: "graphite", preview: "short", readerSize: "normal",
    ...readStorage(SETTINGS_KEY),
};
if (!Array.isArray(settings.profiles)) settings.profiles = ["default"];
if (!settings.profiles.includes(settings.profile)) settings.profiles.push(settings.profile);
if (!["small", "large", "hidden"].includes(settings.imageSize)) {
    settings.imageSize = settings.showImages === false ? "hidden" : settings.showImages === true ? "small" : "large";
}
delete settings.showImages;

const catalog = new Recommendations();
const cards = $("cards");
const more = $("more-button");
const status = $("view-status");
const reader = $("reader");
const readerScroll = $("reader-scroll");
const articleText = $("article-text");
const themePreference = matchMedia("(prefers-color-scheme: dark)");
const mobileLayout = matchMedia("(max-width: 620px)");
const themeColor = document.querySelector('meta[name="theme-color"]');
const appearanceControls = $("appearance-settings").querySelectorAll("[data-setting]");
const feedTabs = $("feed-tabs");
const topicsDialog = $("topics-dialog");
const topicSearch = $("topic-search");
const cardArticles = new WeakMap();
const onlineOffsets = new Map();
const opened = new Set();
const readerPositions = new Map();
const tabStates = new Map();
let topics = [];
let topicMap = new Map();
let profile = loadProfile();
let view = "feed";
let feedFilter = "";
let activeTabKey;
let renderedQuery;
let session = { shown: new Set(), recent: [], batches: 0 };
let saveTimer;
let catalogReady = false;
let legacyPromise;
let legacyLoaded = false;
let readerRequest;
let readerArticle;
let readerLocation = "";
let readerTimer;
let searchRequest;
let searchTimer;
let onlineRequest;
let installPrompt;
let manifestTheme;
let lastVisibleAt = Date.now();
let feedScrollAnchor = Math.max(0, window.scrollY);

function readStorage(key) {
    try {
        return JSON.parse(localStorage.getItem(key) || "{}") || {};
    } catch {
        return {};
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch { }
}

function loadProfile() {
    const data = settings.storeData ? readStorage(PROFILE_PREFIX + settings.profile) : {};
    const ageDays = Math.min(60, Math.max(0, (Date.now() - (data.signalsUpdated || Date.now())) / 86_400_000));
    const decay = 0.96 ** ageDays;
    const scores = data.signals || migrateScores(data.categoryScores);
    return {
        name: data.profileName || "По умолчанию",
        interests: Array.isArray(data.interests) ? data.interests : [],
        pinnedTopics: new Set(Array.isArray(data.pinnedTopics) ? data.pinnedTopics : []),
        signals: Object.assign(Object.create(null), Object.fromEntries(Object.entries(scores)
            .filter(([, value]) => Number.isFinite(value)).map(([key, value]) => [key, value * decay])
            .filter(([, value]) => Math.abs(value) >= 0.015))),
        seen: new Set(Array.isArray(data.seenPosts) ? data.seenPosts.map(Number).slice(-MAX_HISTORY) : []),
        saved: new Set(Array.isArray(data.likedPosts) ? data.likedPosts.map(Number) : []),
        hidden: new Set(Array.isArray(data.hiddenPosts) ? data.hiddenPosts.map(Number).slice(-MAX_HISTORY) : []),
        votes: new Map(Object.entries(data.votes || {})
            .filter(([id, vote]) => Number.isSafeInteger(Number(id)) && (vote === 1 || vote === -1))
            .map(([id, vote]) => [Number(id), vote])),
        read: new Set(Array.isArray(data.readPosts) ? data.readPosts.map(Number).slice(-MAX_HISTORY) : []),
        savedRows: data.savedRows || {},
        time: data.timeSpentTotal || 0,
    };
}

function saveProfile() {
    clearTimeout(saveTimer);
    if (!settings.storeData) return;
    writeStorage(PROFILE_PREFIX + settings.profile, {
        profileName: profile.name, interests: profile.interests, pinnedTopics: [...profile.pinnedTopics],
        signals: profile.signals, signalsUpdated: Date.now(),
        seenPosts: [...profile.seen], likedPosts: [...profile.saved], hiddenPosts: [...profile.hidden],
        votes: Object.fromEntries(profile.votes),
        readPosts: [...profile.read], savedRows: profile.savedRows, timeSpentTotal: profile.time,
    });
}

function queueSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveProfile, 250);
}

function addBounded(set, value) {
    set.add(value);
    if (set.size > MAX_HISTORY) set.delete(set.values().next().value);
}

function recordTime() {
    if (lastVisibleAt) profile.time += Date.now() - lastVisibleAt;
    lastVisibleAt = document.hidden ? 0 : Date.now();
}

function applySettings() {
    const root = document.documentElement;
    Object.assign(root.dataset, {
        theme: settings.theme, palette: settings.palette, preview: settings.preview,
        images: settings.imageSize, readerSize: settings.readerSize,
    });
    const dark = settings.theme === "theme-dark" || (settings.theme === "theme-auto" && themePreference.matches);
    themeColor.content = getComputedStyle(root).getPropertyValue(dark ? "--canvas-dark" : "--canvas-light").trim();
    syncManifestTheme();
}

function syncManifestTheme() {
    const worker = navigator.serviceWorker?.controller;
    const color = themeColor.content;
    if (!worker || (manifestTheme?.worker === worker && manifestTheme.color === color)) return;
    manifestTheme = { worker, color };
    worker.postMessage({ type: "manifest-theme", color });
}
applySettings();
themePreference.addEventListener("change", applySettings);
document.addEventListener("visibilitychange", () => { recordTime(); saveProfile(); });
window.addEventListener("pagehide", () => { recordTime(); saveProfile(); });

function articleHash(title, section = "") {
    const params = new URLSearchParams({ article: title });
    if (section) params.set("section", section);
    return "#" + params;
}

function setPicture(card, source, priority = false) {
    const picture = card.querySelector(".card-image");
    const image = picture.querySelector("img");
    if (image.getAttribute("src") === source) return;
    image.onerror = () => { picture.hidden = true; };
    if (priority) {
        image.loading = "eager";
        image.fetchPriority = "high";
    }
    image.src = source;
    picture.hidden = false;
}

function loadCardPicture(card, priority = false) {
    if (settings.imageSize === "hidden") return;
    const article = cardArticles.get(card);
    const source = wikimediaImage(article.image);
    if (source) setPicture(card, source, priority);
    else if (article.thumb) thumbnailObserver.observe(card);
}

const thumbnailObserver = new IntersectionObserver(async entries => {
    const visible = entries.filter(entry => entry.isIntersecting).map(entry => entry.target);
    if (settings.imageSize === "hidden" || !visible.length || !navigator.onLine) return;
    visible.forEach(card => thumbnailObserver.unobserve(card));
    for (let i = 0; i < visible.length; i += 20) {
        const batch = visible.slice(i, i + 20);
        try {
            const images = await fetchThumbnails([...new Set(batch.map(card => Number(card.dataset.id)))]);
            for (const card of batch) {
                const article = cardArticles.get(card);
                const image = images.get(article.id);
                if (image) {
                    article.image = image;
                    if (card.isConnected && settings.imageSize !== "hidden") setPicture(card, image);
                }
            }
        } catch { }
    }
}, { rootMargin: "150px 0px" });

function renderSaveButton(button, article) {
    const saved = profile.saved.has(article.id);
    const action = saved ? "Убрать из избранного" : "В избранное";
    button.setAttribute("aria-pressed", saved);
    button.setAttribute("aria-label", action);
    button.title = action;
}

function toggleSaved(article) {
    if (profile.saved.delete(article.id)) {
        delete profile.savedRows[article.id];
        adjustInterest(profile, article, -2.8);
    } else {
        profile.saved.add(article.id);
        profile.savedRows[article.id] = [
            article.title, article.id, article.text, article.thumb, article.keys, [], article.topicKeys, article.image,
        ];
        adjustInterest(profile, article, 2.8);
    }
    queueSave();
    tabStates.delete("saved");
    if (readerArticle?.id === article.id) renderSaveButton($("reader-save"), article);
    if (view === "saved") {
        showSaved();
        return;
    }
    for (const button of cards.querySelectorAll(`.card[data-id="${article.id}"] .card-save`)) {
        renderSaveButton(button, article);
    }
}

function overviewOf(article) {
    return article.topicKeys.map(key => topicMap.get(key)).find(Boolean);
}

function renderVotes(card, article) {
    const vote = profile.votes.get(article.id) || 0;
    for (const button of card.querySelectorAll("[data-vote]")) {
        button.setAttribute("aria-pressed", Number(button.dataset.vote) === vote);
    }
}

function toggleVote(card, article, vote) {
    const previous = profile.votes.get(article.id) || 0;
    const next = previous === vote ? 0 : vote;
    const weight = value => value > 0 ? 3.5 : value < 0 ? -4.5 : 0;
    if (next) profile.votes.set(article.id, next);
    else profile.votes.delete(article.id);
    adjustInterest(profile, article, weight(next) - weight(previous));
    renderVotes(card, article);
    queueSave();
}

const seenObserver = new IntersectionObserver(entries => {
    if (document.hidden || reader.open || view !== "feed") return;
    for (const entry of entries) {
        if (!entry.isIntersecting || !entry.target.isConnected) continue;
        seenObserver.unobserve(entry.target);
        const id = Number(entry.target.dataset.id);
        if (!profile.seen.has(id)) {
            addBounded(profile.seen, id);
            queueSave();
        }
    }
}, { threshold: 0.5 });

function cardFor(article, priority = false) {
    const card = $("card-template").content.firstElementChild.cloneNode(true);
    card.dataset.id = article.id;
    cardArticles.set(card, article);
    const preview = card.querySelector(".card-link");
    const picture = card.querySelector(".card-image");
    for (const link of [preview, picture]) {
        link.href = articleHash(article.title);
        link.dataset.article = article.title;
    }
    preview.setAttribute("aria-label", article.title);
    card.querySelector(".card-title").textContent = article.title;
    const mixedFeed = view === "feed" && (!feedFilter || feedFilter === "discover");
    card.querySelector(".card-topic").textContent = mixedFeed ? overviewOf(article)?.label || "" : "";
    card.querySelector(".card-excerpt").textContent = articlePreview(article.text);
    loadCardPicture(card, priority);
    renderVotes(card, article);
    for (const button of card.querySelectorAll("[data-vote]")) {
        button.addEventListener("click", () => toggleVote(card, article, Number(button.dataset.vote)));
    }
    const bookmark = card.querySelector(".card-save");
    renderSaveButton(bookmark, article);
    bookmark.addEventListener("click", () => toggleSaved(article));
    if (view === "feed") seenObserver.observe(card);
    return card;
}

function setCards(articles) {
    seenObserver.disconnect();
    thumbnailObserver.disconnect();
    cards.replaceChildren(...articles.map((article, index) => cardFor(article, index === 0)));
}

cards.addEventListener("contextmenu", event => {
    if (event.target.closest(".card-actions button")) event.preventDefault();
});

function resetFeed() {
    session = { shown: new Set(), recent: [], batches: 0 };
    setCards([]);
    appendBatch();
}

function appendBatch() {
    if (view !== "feed" || !catalogReady) return;
    const batch = [];
    for (let i = 0; i < 7; i++) {
        const article = catalog.next(profile, session, feedFilter);
        if (!article) break;
        session.shown.add(article.id);
        session.recent.push(overviewOf(article)?.key);
        if (session.recent.length > 4) session.recent.shift();
        batch.push(cardFor(article, i === 0 && !cards.childElementCount));
    }
    cards.append(...batch);
    const exhausted = batch.length < 7;
    status.textContent = cards.childElementCount ? "" : "Пока нет статей по этой теме.";
    if (exhausted && !legacyLoaded) loadLegacy();
    more.hidden = exhausted;
    if (!exhausted) {
        session.batches++;
        if (session.batches % 3 === 1) expandFeed();
    } else if (feedFilter && feedFilter !== "discover") {
        expandFeed();
    }
}

new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting) && !more.hidden && !reader.open && !document.querySelector(".panel[open]")) {
        appendBatch();
    }
}, { rootMargin: "150px 0px" }).observe(more);

more.addEventListener("click", appendBatch);

function selectFeed(filter) {
    if (view === "feed" && feedFilter === filter) return;
    feedFilter = filter;
    setView("feed");
}

function renderFeedTabs() {
    const active = feedTabs.contains(document.activeElement) ? document.activeElement.dataset.feed : undefined;
    const keys = new Set([...profile.pinnedTopics, feedFilter]);
    feedTabs.querySelectorAll("[data-topic-tab]").forEach(button => button.remove());
    for (const key of keys) {
        const topic = topicMap.get(key);
        if (!topic) continue;
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = "topic-button";
        tab.dataset.feed = key;
        tab.dataset.topicTab = "";
        tab.textContent = topic.label;
        feedTabs.append(tab);
    }
    for (const tab of feedTabs.querySelectorAll("[data-feed]")) {
        const selected = tab.dataset.feed === feedFilter;
        tab.setAttribute("aria-pressed", selected);
        if (tab.dataset.feed === active) tab.focus({ preventScroll: true });
        if (selected && view === "feed") {
            const visible = feedTabs.getBoundingClientRect();
            const position = tab.getBoundingClientRect();
            if (position.right > visible.right) feedTabs.scrollLeft += position.right - visible.right;
            else if (position.left < visible.left) feedTabs.scrollLeft -= visible.left - position.left;
        }
    }
}

feedTabs.addEventListener("click", event => {
    const tab = event.target.closest("[data-feed]");
    if (tab) selectFeed(tab.dataset.feed);
});

function renderTopicPicker(focusKey) {
    const query = normalize(topicSearch.value);
    const pinned = [];
    const unpinned = [];
    let focus;
    for (const topic of topics) {
        if (query && !normalize(topic.label).includes(query)) continue;
        const row = $("topic-template").content.firstElementChild.cloneNode(true);
        const name = row.querySelector(".topic-name");
        const pin = row.querySelector(".pin-topic");
        const isPinned = profile.pinnedTopics.has(topic.key);
        name.querySelector("span").textContent = topic.label;
        name.querySelector("path").setAttribute("d", topicIcons[topic.key] || "M9 5H5v4m10-4h4v4M5 15v4h4m10-4v4h-4m-6-7h6");
        if (feedFilter === topic.key) name.setAttribute("aria-current", "true");
        name.addEventListener("click", () => {
            topicsDialog.close();
            selectFeed(topic.key);
        });
        pin.setAttribute("aria-pressed", isPinned);
        pin.setAttribute("aria-label", `${isPinned ? "Открепить" : "Закрепить"} «${topic.label}»`);
        pin.addEventListener("click", () => {
            if (isPinned) profile.pinnedTopics.delete(topic.key);
            else profile.pinnedTopics.add(topic.key);
            saveProfile();
            renderFeedTabs();
            renderTopicPicker(topic.key);
        });
        (isPinned ? pinned : unpinned).push(row);
        if (focusKey === topic.key) focus = pin;
    }
    $("pinned-list").replaceChildren(...pinned);
    $("topic-list").replaceChildren(...unpinned);
    $("pinned-topics").hidden = Boolean(query && !pinned.length);
    $("pinned-empty").hidden = Boolean(pinned.length);
    $("all-topics-title").parentElement.hidden = !unpinned.length;
    $("topics-empty").hidden = Boolean(pinned.length || unpinned.length);
    focus?.focus({ preventScroll: true });
}

function openTopicPicker() {
    topicSearch.value = "";
    renderTopicPicker();
    topicsDialog.showModal();
    topicsDialog.querySelector(".close").focus();
}
$("topics-button").addEventListener("click", openTopicPicker);
topicSearch.addEventListener("input", () => renderTopicPicker());

function saveTab() {
    if (!activeTabKey || !catalogReady) return;
    if (view === "search" && renderedQuery !== $("search-input").value.trim()) return;
    if (view === "saved" && !legacyLoaded && cards.childElementCount < profile.saved.size) return;
    const content = document.createDocumentFragment();
    const scroll = window.scrollY;
    content.append(...cards.children);
    tabStates.set(activeTabKey, { content, scroll, session, status: status.textContent, more: !more.hidden });
}

function clearFeedTabs() {
    for (const key of tabStates.keys()) {
        if (key.startsWith("feed:")) tabStates.delete(key);
    }
    if (view === "feed") activeTabKey = undefined;
}

function showFeedNavigation() {
    document.documentElement.removeAttribute("data-feed-compact");
    feedScrollAnchor = Math.max(0, window.scrollY);
}

function restoreTabScroll(top) {
    window.scrollTo({ top, behavior: "instant" });
    showFeedNavigation();
}

function updateFeedNavigation() {
    if (!mobileLayout.matches || view !== "feed" || document.querySelector("dialog[open]")) return;
    const top = Math.max(0, window.scrollY);
    const root = document.documentElement;
    if (top <= 8) {
        showFeedNavigation();
    } else if (root.hasAttribute("data-feed-compact")) {
        feedScrollAnchor = Math.max(top, feedScrollAnchor);
        if (feedScrollAnchor - top >= 14) showFeedNavigation();
    } else {
        feedScrollAnchor = Math.min(top, feedScrollAnchor);
        if (top >= 120 && top - feedScrollAnchor >= 24) {
            root.setAttribute("data-feed-compact", "");
            feedScrollAnchor = top;
        }
    }
}

window.addEventListener("scroll", updateFeedNavigation, { passive: true });
mobileLayout.addEventListener("change", showFeedNavigation);
document.addEventListener("keydown", event => {
    if (event.key === "Tab" && document.documentElement.hasAttribute("data-feed-compact")) showFeedNavigation();
});

function setView(next) {
    const key = next === "feed" ? `feed:${feedFilter}` : next;
    if (key === activeTabKey) {
        showFeedNavigation();
        return;
    }
    saveTab();
    seenObserver.disconnect();
    thumbnailObserver.disconnect();
    view = next;
    activeTabKey = key;
    clearTimeout(searchTimer);
    searchRequest?.abort();
    if (onlineRequest) {
        onlineRequest.abort();
        onlineRequest = null;
    }
    for (const button of document.querySelectorAll(".navigation [data-view]")) {
        if (button.dataset.view === next) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
    }
    $("search-form").hidden = next !== "search";
    $("topic-nav").hidden = next !== "feed";
    if (next === "feed") renderFeedTabs();
    more.hidden = true;
    const heading = $("view-title");
    heading.classList.toggle("sr-only", next !== "saved");
    if (next === "feed") {
        heading.textContent = (feedFilter === "discover" ? "Обзор" : topicMap.get(feedFilter)?.label) || "Для вас";
    } else {
        heading.textContent = next === "search" ? "Поиск" : "Избранное";
    }
    const previous = tabStates.get(key);
    if (previous) {
        tabStates.delete(key);
        session = previous.session;
        cards.replaceChildren(previous.content);
        status.textContent = previous.status;
        more.hidden = !previous.more;
        for (const card of cards.children) {
            const article = cardArticles.get(card);
            renderVotes(card, article);
            renderSaveButton(card.querySelector(".card-save"), article);
            loadCardPicture(card);
            if (next === "feed") seenObserver.observe(card);
        }
        restoreTabScroll(previous.scroll);
        return;
    }
    if (next === "feed") {
        resetFeed();
        if (!catalogReady) status.textContent = "Загружаем каталог…";
    } else if (next === "search") performSearch();
    else showSaved();
    restoreTabScroll(0);
}

function showSaved() {
    const saved = [...profile.saved].reverse().map(id => {
        if (catalog.articles.has(id)) return catalog.articles.get(id);
        const row = profile.savedRows[id];
        return row ? prepareArticle(row, topics) : null;
    }).filter(Boolean);
    setCards(saved);
    status.textContent = saved.length ? "" : profile.saved.size && !legacyLoaded
        ? "Загружаем избранное…" : "Здесь будут статьи, которые вы добавите в избранное.";
    if (saved.length < profile.saved.size && !legacyLoaded) loadLegacy();
}

function addResults(rows, topic) {
    return rows.map(row => {
        const article = catalog.add(prepareArticle(row, topics));
        catalog.assignTopic(article, topic);
        return article;
    });
}

async function performSearch() {
    searchRequest?.abort();
    const query = $("search-input").value.trim();
    renderedQuery = query;
    if (!query) {
        setCards([]);
        status.textContent = "Введите название или ключевое слово.";
        return;
    }
    const local = catalog.search(query);
    if (!local.length) renderedQuery = undefined;
    setCards(local);
    status.textContent = local.length ? "" : "Ищем статьи…";
    const controller = new AbortController();
    searchRequest = controller;
    try {
        const online = addResults(await searchWiki(query, { signal: controller.signal }));
        if (controller.signal.aborted || view !== "search") return;
        const results = [...new Map([...online, ...local].map(article => [article.id, article])).values()];
        setCards(results);
        status.textContent = results.length ? "" : "Статей по этому запросу не найдено.";
        renderedQuery = query;
    } catch {
        if (controller.signal.aborted || view !== "search") return;
        if (!local.length && !legacyLoaded) {
            await loadLegacy();
            if (controller.signal.aborted || view !== "search") return;
            setCards(catalog.search(query));
        }
        status.textContent = cards.childElementCount ? "" : "Поиск в Википедии недоступен. Попробуйте ещё раз.";
        renderedQuery = query;
    }
}

$("search-form").addEventListener("submit", event => {
    event.preventDefault();
    clearTimeout(searchTimer);
    performSearch();
});
$("search-input").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchTimer = setTimeout(performSearch, 350);
});

async function expandFeed() {
    if (!settings.onlineFeed || !navigator.onLine || onlineRequest || !topics.length) return;
    const preferred = topics.filter(topic => profile.interests.includes(topic.key));
    const pool = preferred.length && feedFilter !== "discover" ? preferred : topics;
    const topic = topicMap.get(feedFilter) || pool[Math.floor(Math.random() * pool.length)];
    const offset = onlineOffsets.get(topic.key) ?? 96;
    if (offset >= 480) return;
    const controller = new AbortController();
    onlineRequest = controller;
    try {
        const query = "articletopic:" + topic.wiki + (topic.query ? " " + topic.query : "");
        const rows = await searchWiki(query, { signal: controller.signal, offset, browse: true });
        if (controller.signal.aborted) return;
        const previousSize = catalog.all.length;
        addResults(rows, topic.key);
        onlineOffsets.set(topic.key, rows.length ? offset + 16 : 480);
        if (catalog.all.length > previousSize && view === "feed" && more.hidden &&
            (!feedFilter || feedFilter === "discover" || feedFilter === topic.key)) appendBatch();
    } catch {
        // The bundled catalog remains available when Wikipedia is unreachable.
    } finally {
        if (onlineRequest === controller) onlineRequest = null;
    }
}

async function getJSON(path) {
    const response = await fetch(path);
    if (!response.ok) throw new Error(path + ": " + response.status);
    return response.json();
}

function loadLegacy() {
    if (legacyPromise) return legacyPromise;
    legacyPromise = (async () => {
        const { pages } = await getJSON("smoldata.json");
        for (let i = 0; i < pages.length; i += 500) {
            addResults(pages.slice(i, i + 500));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        legacyLoaded = true;
        if (view === "saved" && cards.childElementCount < profile.saved.size) showSaved();
        if (view === "feed" && more.hidden) appendBatch();
    })().catch(() => {
        legacyPromise = null;
    });
    return legacyPromise;
}

function sectionKey(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function scrollToSection(section) {
    if (!section) return;
    for (const node of articleText.querySelectorAll("[id]")) {
        if (node.id === section) {
            for (let details = node.closest("details"); details; details = details.parentElement.closest("details")) {
                details.open = true;
            }
            node.scrollIntoView({ block: "start" });
            return;
        }
    }
}

function openArticle(title, section = "") {
    if ($("settings-dialog").open) $("settings-dialog").close();
    history.pushState({ readerDepth: (history.state?.readerDepth || 0) + 1 }, "", articleHash(title, section));
    syncReader();
}

function closeArticle() {
    if (history.state?.readerDepth) history.back();
    else {
        history.replaceState(null, "", location.pathname + location.search);
        syncReader();
    }
}

function renderSections(article) {
    const sections = article.mobile
        ? [...articleText.querySelectorAll("section > :is(h2,h3,h4,h5,h6)[id], .pcs-edit-section-header > h2[id]")]
            .map(node => ({ anchor: node.id, label: node.textContent.trim(), level: Number(node.tagName[1]) - 1 }))
        : (article.sections || []).map(section => ({
            anchor: section.linkAnchor || section.anchor,
            label: new DOMParser().parseFromString(section.line, "text/html").body.textContent,
            level: section.toclevel,
        }));
    const list = $("section-list");
    list.replaceChildren(...sections.map(section => {
        const item = document.createElement("li");
        if (section.level > 1) item.className = "subsection";
        const link = document.createElement("a");
        link.href = "#" + encodeURIComponent(section.anchor);
        link.textContent = section.label;
        item.append(link);
        return item;
    }));
    $("reader-contents-button").hidden = !sections.length;
}

async function syncReader() {
    readerRequest?.abort();
    clearTimeout(readerTimer);
    $("article-contents").hidePopover?.();
    if (reader.open && readerLocation && articleText.childElementCount) {
        if (readerPositions.size === 50) readerPositions.delete(readerPositions.keys().next().value);
        readerPositions.set(readerLocation, {
            scroll: readerScroll.scrollTop,
            openTables: [...articleText.querySelectorAll(".article-table")].map(table => table.open),
        });
    }
    readerLocation = location.hash;
    const params = new URLSearchParams(location.hash.slice(1));
    const title = params.get("article");
    if (!title) {
        if (reader.open) reader.close();
        readerArticle = null;
        return;
    }
    const controller = new AbortController();
    readerRequest = controller;
    const startedProfile = profile;
    const known = catalog.search(title, 1).find(article => article.searchable === normalize(title));
    readerArticle = known || null;
    $("article-title").textContent = title;
    $("article-description").hidden = true;
    $("article-source").href = wikiLink(title);
    $("reader-status").textContent = "Загружаем статью…";
    $("reader-retry").hidden = true;
    $("reader-contents-button").hidden = true;
    $("article-credit").hidden = true;
    $("reader-save").hidden = !known;
    if (known) renderSaveButton($("reader-save"), known);
    articleText.replaceChildren();
    if (!reader.open) reader.showModal();
    readerScroll.scrollTop = 0;
    try {
        const article = await fetchArticle(title, controller.signal);
        if (controller.signal.aborted) return;
        const content = formatArticle(article);
        const extract = (content.querySelector("section > p") || content.querySelector("p"))?.textContent.trim().slice(0, 600) || "";
        readerArticle = catalog.articles.get(article.pageid) || catalog.add(
            prepareArticle([article.title, article.pageid, extract, null, [], []], topics));
        $("article-title").textContent = article.title;
        $("article-description").textContent = article.description || "";
        $("article-description").hidden = !article.description;
        $("article-source").href = wikiLink(article.title);
        $("article-revision").href = article.revid
            ? "https://ru.wikipedia.org/w/index.php?oldid=" + article.revid : wikiLink(article.title);
        $("reader-status").textContent = "";
        articleText.replaceChildren(content);
        renderSections(article);
        $("article-credit").hidden = false;
        $("reader-save").hidden = false;
        renderSaveButton($("reader-save"), readerArticle);
        requestAnimationFrame(() => {
            if (controller.signal.aborted) return;
            const previous = readerPositions.get(readerLocation);
            if (previous) {
                articleText.querySelectorAll(".article-table").forEach((table, index) => {
                    table.open = Boolean(previous.openTables[index]);
                });
                readerScroll.scrollTop = previous.scroll;
            } else scrollToSection(params.get("section"));
        });
        if (known && !opened.has(known.id)) {
            opened.add(known.id);
            adjustInterest(profile, known, .65);
            queueSave();
        }
        const read = readerArticle;
        readerTimer = setTimeout(() => {
            if (document.hidden || controller.signal.aborted || profile !== startedProfile || profile.read.has(read.id)) return;
            addBounded(profile.read, read.id);
            adjustInterest(profile, read, 1.65);
            queueSave();
        }, 12_000);
    } catch {
        if (controller.signal.aborted) return;
        $("reader-status").textContent = "Статья недоступна. Проверьте подключение и повторите попытку.";
        if (known?.text) {
            const excerpt = document.createElement("p");
            excerpt.textContent = known.text;
            articleText.append(excerpt);
        }
        $("reader-retry").hidden = false;
    }
}

$("reader-back").addEventListener("click", closeArticle);
$("reader-retry").addEventListener("click", syncReader);
$("reader-save").addEventListener("click", () => { if (readerArticle) toggleSaved(readerArticle); });
reader.addEventListener("cancel", event => { event.preventDefault(); closeArticle(); });
window.addEventListener("popstate", syncReader);
window.addEventListener("hashchange", event => {
    // Traversal already runs through popstate; a directly edited fragment can also open a reader.
    if (!reader.open && new URL(event.newURL).hash.startsWith("#article=")) syncReader();
});
document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest("a[href]");
    if (!link) return;
    if (link.dataset.article) {
        event.preventDefault();
        openArticle(link.dataset.article);
    } else if (articleText.contains(link) || $("section-list").contains(link)) {
        const href = link.getAttribute("href");
        if (href.startsWith("#")) {
            event.preventDefault();
            if ($("section-list").contains(link)) $("article-contents").hidePopover?.();
            scrollToSection(sectionKey(href.slice(1)));
        } else {
            const destination = wikiDestination(link.href);
            if (!destination) return;
            event.preventDefault();
            if (destination.title === $("article-title").textContent && destination.section) scrollToSection(destination.section);
            else openArticle(destination.title, destination.section);
        }
    }
});

function openInterests() {
    if (topicsDialog.open) topicsDialog.close();
    const options = $("interest-options");
    options.replaceChildren(...topics.map(topic => {
        const label = document.createElement("label");
        label.className = "interest-option";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = topic.key;
        input.checked = profile.interests.includes(topic.key);
        label.append(input, topic.label);
        return label;
    }));
    $("interests-dialog").showModal();
}
$("interests-button").addEventListener("click", openInterests);
$("interests-form").addEventListener("submit", event => {
    event.preventDefault();
    profile.interests = [...$("interest-options").querySelectorAll(":checked")].map(input => input.value);
    feedFilter = "";
    queueSave();
    $("interests-dialog").close();
    clearFeedTabs();
    setView("feed");
});

function updateSettingsPanel() {
    for (const control of appearanceControls) {
        const value = settings[control.dataset.setting];
        if (control.type === "radio") control.checked = control.value === value;
        else if (control.type === "checkbox") control.checked = value;
        else control.value = value;
    }
    $("store-data").checked = settings.storeData;
    $("online-feed").checked = settings.onlineFeed;
    $("delete-profile").disabled = settings.profiles.length < 2;
    const select = $("profile-select");
    select.replaceChildren(...settings.profiles.map(id => new Option(
        id === settings.profile ? profile.name : readStorage(PROFILE_PREFIX + id).profileName || "По умолчанию", id)));
    select.value = settings.profile;
    recordTime();
    const minutes = Math.floor(profile.time / 60000);
    $("stats-text").textContent = `В ленте: ${profile.seen.size} · Прочитано: ${profile.read.size} · В избранном: ${profile.saved.size} · В приложении: ${minutes} мин`;
    const list = $("stats-topics");
    list.replaceChildren(...topics.map(topic => [topic, profile.signals["t:" + topic.key] || 0])
        .filter(([, score]) => score > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([topic]) => {
            const item = document.createElement("li");
            item.textContent = topic.label;
            return item;
        }));
}

function changeProfile(id) {
    recordTime();
    saveProfile();
    settings.profile = id;
    writeStorage(SETTINGS_KEY, settings);
    profile = loadProfile();
    opened.clear();
    tabStates.clear();
    activeTabKey = undefined;
    feedFilter = "";
    setView("feed");
    updateSettingsPanel();
}

$("settings-button").addEventListener("click", () => {
    updateSettingsPanel();
    $("settings-dialog").showModal();
});
$("appearance-settings").addEventListener("change", event => {
    const control = event.target;
    const key = control.dataset.setting;
    if (!key) return;
    settings[key] = control.type === "checkbox" ? control.checked : control.value;
    writeStorage(SETTINGS_KEY, settings);
    applySettings();
    if (key === "imageSize") {
        thumbnailObserver.disconnect();
        if (settings.imageSize !== "hidden") for (const card of cards.children) loadCardPicture(card);
    }
});
$("store-data").addEventListener("change", event => {
    settings.storeData = event.target.checked;
    writeStorage(SETTINGS_KEY, settings);
    saveProfile();
});
$("online-feed").addEventListener("change", event => {
    settings.onlineFeed = event.target.checked;
    writeStorage(SETTINGS_KEY, settings);
    if (!settings.onlineFeed) {
        onlineRequest?.abort();
        onlineRequest = null;
    } else if (view === "feed") expandFeed();
});
$("profile-select").addEventListener("change", event => changeProfile(event.target.value));
$("add-profile").addEventListener("click", () => {
    const name = prompt("Название профиля")?.trim();
    if (!name) return;
    const id = crypto.randomUUID?.() || Math.random().toString(36).slice(2);
    settings.profiles.push(id);
    writeStorage(PROFILE_PREFIX + id, { profileName: name });
    changeProfile(id);
    profile.name = name;
    saveProfile();
    updateSettingsPanel();
});
$("delete-profile").addEventListener("click", () => {
    if (!confirm(`Удалить профиль «${profile.name}»?`)) return;
    const old = settings.profile;
    settings.profiles = settings.profiles.filter(id => id !== old);
    changeProfile(settings.profiles[0]);
    localStorage.removeItem(PROFILE_PREFIX + old);
});
$("reset-profile").addEventListener("click", () => {
    if (!confirm("Сбросить историю и настройки рекомендаций? Избранное сохранится.")) return;
    profile.interests = [];
    profile.signals = Object.create(null);
    profile.seen.clear();
    profile.hidden.clear();
    profile.votes.clear();
    profile.read.clear();
    opened.clear();
    saveProfile();
    feedFilter = "";
    clearFeedTabs();
    setView("feed");
    updateSettingsPanel();
});
$("reset-all").addEventListener("click", async () => {
    if (!confirm("Удалить все профили и настройки приложения?")) return;
    settings.storeData = false;
    clearTimeout(saveTimer);
    for (const id of settings.profiles) localStorage.removeItem(PROFILE_PREFIX + id);
    localStorage.removeItem(SETTINGS_KEY);
    if ("caches" in window) {
        try {
            const keys = await caches.keys();
            await Promise.all(keys.filter(key => key.startsWith("rukipedia-articles-") || key === "rukipedia-appearance")
                .map(key => caches.delete(key)));
        } catch { }
    }
    location.reload();
});

document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => {
    setView(button.dataset.view);
    if (view === "search" && !$("search-input").value) {
        $("search-input").focus({ preventScroll: true });
    }
}));

window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installPrompt = event;
});
window.addEventListener("appinstalled", () => {
    installPrompt = null;
    $("install-button").hidden = true;
});
$("install-button").hidden = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
$("install-button").addEventListener("click", async () => {
    if (installPrompt) {
        const promptEvent = installPrompt;
        installPrompt = null;
        await promptEvent.prompt();
    } else if (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
        alert("В Safari нажмите «Поделиться» → «На экран Домой».");
    } else {
        alert("В меню браузера выберите «Установить приложение» или «Добавить на главный экран».");
    }
});

async function init() {
    try {
        const definitions = await getJSON("topics.json");
        topics = definitions.map(topic => ({ ...topic, pattern: new RegExp(topic.pattern.replaceAll("ё", "е"), "i") }));
        topicMap = new Map(topics.map(topic => [topic.key, topic]));
        try {
            const response = await fetch("catalog.json.gz");
            if (!response.ok) throw new Error("Starter catalog: " + response.status);
            const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
            const data = await new Response(stream).json();
            for (const row of data.pages) catalog.add(prepareArticle(row, topics, true));
        } catch {
            await loadLegacy();
        }
        if (!catalog.all.length) throw new Error("Empty catalog");
        catalogReady = true;
        $("topics-button").disabled = false;
        activeTabKey = undefined;
        setView(view);
        if (!navigator.connection?.saveData) setTimeout(loadLegacy, 1600);
    } catch {
        status.textContent = "Каталог не загрузился. Обновите страницу, чтобы повторить.";
    }
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", syncManifestTheme);
    navigator.serviceWorker.addEventListener("message", event => {
        if (event.source !== navigator.serviceWorker.controller || event.data?.type !== "manifest-theme" ||
            event.data.color !== themeColor.content) return;
        const manifest = document.querySelector('link[rel="manifest"]');
        manifest.replaceWith(manifest.cloneNode());
    });
    navigator.serviceWorker.register("./sw.js").catch(error => console.warn("Rukipedia service worker", error));
}

syncReader();
init();
