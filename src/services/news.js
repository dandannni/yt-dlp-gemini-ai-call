import RSSParser from "rss-parser";
import { isHebrewText } from "../config.js";
import { recordFailure } from "./logger.js";

const parser = new RSSParser();

export const NEWS_CHANNELS = {
    1: {
        id: 1,
        nameEn: "Ynet Breaking",
        nameHe: "מבזקי וויינט",
        urls: {
            en: ["https://www.ynet.co.il/Integration/StoryRss3082.xml", "https://www.ynetnews.com/Integration/StoryRss3082.xml"],
            he: ["https://www.ynet.co.il/Integration/StoryRss1854.xml", "https://www.ynet.co.il/Integration/StoryRss2.xml"]
        }
    },
    2: {
        id: 2,
        nameEn: "Tech News",
        nameHe: "טכנולוגיה וגיקטיים",
        urls: {
            en: ["https://techcrunch.com/feed/", "https://www.theverge.com/rss/index.xml"],
            he: ["https://www.geektime.co.il/feed/", "https://www.ynet.co.il/Integration/StoryRss544.xml"]
        }
    },
    3: {
        id: 3,
        nameEn: "Sports",
        nameHe: "חדשות ספורט",
        urls: {
            en: ["https://feeds.bbci.co.uk/sport/rss.xml"],
            he: ["https://www.ynet.co.il/Integration/StoryRss3.xml", "https://feeds.bbci.co.uk/sport/rss.xml"]
        }
    },
    4: {
        id: 4,
        nameEn: "World News",
        nameHe: "חדשות עולם",
        urls: {
            en: ["https://feeds.bbci.co.uk/news/world/rss.xml", "https://feeds.npr.org/1004/rss.xml", "https://www.theguardian.com/world/rss"],
            he: ["https://feeds.bbci.co.uk/news/world/rss.xml", "https://feeds.npr.org/1004/rss.xml"]
        }
    }
};

const channelCache = new Map(); // key `${channelId}_${mode}` -> { timestamp, items }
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

export async function getNewsByChannel(channelId = 1, lang = "en") {
    const channel = NEWS_CHANNELS[parseInt(channelId, 10)] || NEWS_CHANNELS[1];
    const mode = lang === "he" ? "he" : "en";
    const cacheKey = `${channel.id}_${mode}`;
    const cacheEntry = channelCache.get(cacheKey);
    if (cacheEntry && (Date.now() - cacheEntry.timestamp < CACHE_TTL_MS) && cacheEntry.items.length > 0) {
        return cacheEntry.items;
    }

    const urls = channel.urls[mode] || channel.urls.en;
    let lastErr = null;

    for (const feedUrl of urls) {
        try {
            const res = await fetch(feedUrl, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
                    "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*"
                },
                signal: AbortSignal.timeout(6000)
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const xmlText = await res.text();
            const feed = await parser.parseString(xmlText);
            const items = (feed.items || []).slice(0, 20).map((it, idx) => {
                const fallbackTitle = mode === "he" ? "מבזק חדשות" : "Breaking news";
                const cleanTitle = decodeEntities(it.title) || fallbackTitle;
                const cleanSnippet = decodeEntities(it.contentSnippet || it.content || it.summary) || cleanTitle;
                const defaultCreator = channel.id === 1 && mode === "he" ? "כתב ynet" : "";

                return {
                    id: idx,
                    title: cleanTitle,
                    details: cleanSnippet,
                    time: formatIsraelTime(it.pubDate || it.isoDate),
                    creator: decodeEntities(it.creator || it.author) || defaultCreator,
                    pubDate: it.pubDate || it.isoDate || ""
                };
            });

            if (items.length > 0) {
                if (mode === "en" && isHebrewText(items[0].title) && feedUrl !== urls[urls.length - 1]) {
                    continue;
                }
                channelCache.set(cacheKey, { timestamp: Date.now(), items });
                return items;
            }
        } catch (e) {
            lastErr = e;
            console.warn(`[News] ⚠️ RSS fetch failed (${channel.nameEn}, ${mode}, ${feedUrl}):`, e.message);
        }
    }

    if (lastErr) {
        console.error(`News RSS error (${channel.nameEn}):`, lastErr.message);
        recordFailure("NEWS_RSS", `${channel.nameEn}: ${lastErr.message}`, { path: urls[0] });
    }
    return cacheEntry?.items || [];
}

export async function getYnetMivzakim(lang = "en") {
    return getNewsByChannel(1, lang);
}

/**
 * Fetches top headlines across Breaking, Tech, Sports & World in parallel for AI 60s briefing
 */
export async function getMultiChannelHeadlinesText(lang = "en") {
    const mode = lang === "he" ? "he" : "en";
    const results = await Promise.allSettled([
        getNewsByChannel(1, mode),
        getNewsByChannel(2, mode),
        getNewsByChannel(3, mode),
        getNewsByChannel(4, mode)
    ]);
    const labels = [NEWS_CHANNELS[1], NEWS_CHANNELS[2], NEWS_CHANNELS[3], NEWS_CHANNELS[4]];
    const lines = [];
    results.forEach((res, idx) => {
        if (res.status === "fulfilled" && Array.isArray(res.value) && res.value.length > 0) {
            const label = mode === "he" ? labels[idx].nameHe : labels[idx].nameEn;
            const top3 = res.value.slice(0, 3).map(it => it.title).join("; ");
            lines.push(`${label}: ${top3}`);
        }
    });
    return lines.join("\n");
}
