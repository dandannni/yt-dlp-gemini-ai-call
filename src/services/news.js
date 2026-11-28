import RSSParser from "rss-parser";
import { isHebrewText } from "../config.js";
import { recordFailure } from "./logger.js";

const parser = new RSSParser();
const FEED_URLS = {
    en: [
        "https://www.ynet.co.il/Integration/StoryRss3082.xml",
        "https://www.ynetnews.com/Integration/StoryRss3082.xml"
    ],
    he: [
        "https://www.ynet.co.il/Integration/StoryRss1854.xml",
        "https://www.ynet.co.il/Integration/StoryRss2.xml"
    ]
};

const mivzakimCache = {
    en: { timestamp: 0, items: [] },
    he: { timestamp: 0, items: [] }
};
const CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes

function decodeEntities(text) {
    return (text || "")
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
        .replace(/<[^>]*>/g, " ")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;|&apos;/gi, "'")
        .replace(/&rsquo;|&lsquo;/gi, "'")
        .replace(/&rdquo;|&ldquo;/gi, '"')
        .replace(/&amp;/g, "&")
        .replace(/&nbsp;/g, " ")
        .replace(/[*<>]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function formatIsraelTime(pubDate) {
    if (!pubDate) return "";
    try {
        const d = new Date(pubDate);
        if (isNaN(d.getTime())) return "";
        return new Intl.DateTimeFormat("en-GB", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
            timeZone: "Asia/Jerusalem"
        }).format(d);
    } catch (_) {
        return "";
    }
}

export async function getYnetMivzakim(lang = "en") {
    const mode = lang === "he" ? "he" : "en";
    const cacheEntry = mivzakimCache[mode];
    if (Date.now() - cacheEntry.timestamp < CACHE_TTL_MS && cacheEntry.items.length > 0) {
        return cacheEntry.items;
    }

    const urls = FEED_URLS[mode];
    let lastErr = null;

    for (const feedUrl of urls) {
        try {
            const res = await fetch(feedUrl, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
                    "Accept": "application/rss+xml, application/xml, text/xml, */*"
                },
                signal: AbortSignal.timeout(6000)
            });
            if (!res.ok) throw new Error(`Ynet HTTP ${res.status}`);
            const xmlText = await res.text();
            const feed = await parser.parseString(xmlText);
            const items = (feed.items || []).slice(0, 20).map((it, idx) => {
                const fallbackTitle = mode === "he" ? "מבזק חדשות" : "Breaking news";
                const cleanTitle = decodeEntities(it.title) || fallbackTitle;
                const cleanSnippet = decodeEntities(it.contentSnippet || it.content || it.summary) || cleanTitle;
                const defaultCreator = mode === "he" ? "כתב ynet" : "";

                return {
                    id: idx,
                    title: cleanTitle,
                    details: cleanSnippet,
                    time: formatIsraelTime(it.pubDate),
                    creator: decodeEntities(it.creator || it.author) || defaultCreator,
                    pubDate: it.pubDate
                };
            });

            if (items.length > 0) {
                // Guard against geo/CDN serving Hebrew items on the English feed slot when a pure-English fallback exists
                if (mode === "en" && isHebrewText(items[0].title) && feedUrl !== urls[urls.length - 1]) {
                    continue;
                }
                mivzakimCache[mode] = {
                    timestamp: Date.now(),
                    items
                };
                return items;
            }
        } catch (e) {
            lastErr = e;
            console.warn(`[News] ⚠️ RSS fetch failed (${mode}, ${feedUrl}):`, e.message);
        }
    }

    if (lastErr) {
        console.error("Ynet RSS error:", lastErr.message);
        recordFailure("NEWS_RSS", lastErr.message, { path: urls[0] });
    }
    return cacheEntry.items || [];
}
