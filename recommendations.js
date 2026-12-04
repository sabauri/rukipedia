export function normalize(value) {
    return String(value).normalize("NFC").toLowerCase().replace(/ё/g, "е").replaceAll("_", " ").trim();
}

function categoryKeys(categories) {
    return [...new Set(categories.map(normalize))].filter(category =>
        category && !/^(?:википедия|статьи |страницы |шаблоны |кандидаты |публикации )| по алфавиту$|^\d{3,4} год/.test(category)
    ).slice(0, 12);
}

export function prepareArticle(row, topics, starter = false) {
    const [title, id, extract, thumb, categories = [], , suppliedTopics = [], image] = row;
    const keys = categoryKeys(categories);
    const searchable = normalize(title);
    const inferred = topics.filter(topic => keys.some(key => topic.pattern.test(key))).map(topic => topic.key);
    const topicKeys = [...new Set([...suppliedTopics, ...inferred])];
    const text = extract.replace(/\s+/g, " ").replace(/\(\s*[,;–—]?\s*\)|\[источник[^\]]*\]/gi, "").trim();
    return { title, id, searchable, text, thumb, image, keys, topicKeys, starter };
}

export function migrateScores(oldScores = {}) {
    return Object.fromEntries(Object.entries(oldScores).filter(([, value]) => Number.isFinite(value))
        .map(([key, value]) => [normalize(key), Math.max(-3, Math.min(7, value / 100))]));
}

export function adjustInterest(profile, article, amount) {
    for (const [prefix, keys] of [["t:", article.topicKeys], ["", article.keys]]) {
        const share = amount / Math.sqrt(Math.max(keys.length, 1));
        for (const key of keys) {
            const signal = prefix + key;
            profile.signals[signal] = Math.max(-8, Math.min(12, (profile.signals[signal] || 0) + share));
        }
    }
}

export class Recommendations {
    articles = new Map();
    all = [];
    index = new Map();

    add(article) {
        if (this.articles.has(article.id)) return this.articles.get(article.id);
        this.articles.set(article.id, article);
        this.all.push(article);
        this.indexArticle(article);
        return article;
    }

    indexArticle(article) {
        for (const key of [...article.topicKeys.map(topic => "t:" + topic), ...article.keys]) {
            if (!this.index.has(key)) this.index.set(key, []);
            this.index.get(key).push(article);
        }
    }

    assignTopic(article, topic) {
        if (!topic || article.topicKeys.includes(topic)) return;
        article.topicKeys.push(topic);
        if (!this.index.has("t:" + topic)) this.index.set("t:" + topic, []);
        this.index.get("t:" + topic).push(article);
    }

    search(query, limit = 32) {
        query = normalize(query);
        const first = [];
        const rest = [];
        for (const article of this.all) {
            if (article.searchable === query) first.unshift(article);
            else if (article.searchable.startsWith(query) && first.length < limit) first.push(article);
            else if (article.searchable.includes(query) && rest.length < limit) rest.push(article);
        }
        return first.concat(rest).slice(0, limit);
    }

    next(profile, session, filter, random = Math.random) {
        const chosenTopic = filter && filter !== "discover" ? "t:" + filter : "";
        const pool = chosenTopic ? this.index.get(chosenTopic) : this.all;
        if (!pool?.length) return;
        const exploration = filter === "discover" || session.shown.size % 5 === 4;
        const eligible = article => !session.shown.has(article.id) && !profile.hidden.has(article.id);
        const candidates = new Set();
        const sample = (list, count) => {
            if (!list) return;
            if (list.length <= count) {
                for (const article of list) if (eligible(article)) candidates.add(article);
                return;
            }
            for (let i = 0; i < count; i++) {
                const article = list[Math.floor(random() * list.length)];
                if (eligible(article)) candidates.add(article);
            }
        };
        sample(pool, 260);
        if (!chosenTopic && !exploration) {
            const strongest = Object.entries(profile.signals).filter(([key, score]) => score > 0 && this.index.has(key))
                .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key]) => key);
            for (const key of new Set([...profile.interests.map(topic => "t:" + topic), ...strongest])) {
                sample(this.index.get(key), 30);
            }
        }

        let best;
        let bestScore = -Infinity;
        for (const article of candidates.size ? candidates : pool) {
            if (!eligible(article)) continue;
            const topicAffinity = [0];
            for (const topic of article.topicKeys) {
                topicAffinity.push((profile.interests.includes(topic) ? 4 : 0) + (profile.signals["t:" + topic] || 0));
            }
            const values = article.keys.map(key => profile.signals[key] || 0);
            const affinity = Math.max(...topicAffinity) + Math.max(0, ...values) * 0.65
                + Math.min(0, ...values, ...topicAffinity) * 0.8;
            const recent = session.recent.filter(topic => article.topicKeys.includes(topic)).length;
            const quality = (article.image || article.thumb ? 0.6 : 0) + (article.starter ? 1.5 : 0);
            const visited = profile.seen.has(article.id) ? 18 : 0;
            const score = (exploration ? 0 : affinity) + quality - recent * 2.4 - visited + random() * 4;
            if (score > bestScore) {
                best = article;
                bestScore = score;
            }
        }
        return best;
    }
}
