import path from "path";
import fs from "fs";
import { CONFIG } from "../config.js";
import { recordFailure } from "./logger.js";
import { resolveYouTubeAudioStream } from "./music.js";
import { getHugeAudioEpisodes } from "./hugeAudio.js";

let parser = null;
try {
    const RSSParserMod = await import("rss-parser");
    const RSSParserClass = RSSParserMod.default || RSSParserMod;
    parser = new RSSParserClass();
} catch (_) {
    // Falls back seamlessly to native XML regex parser
}

export const PODCAST_CATALOG = [
    {
        id: 1,
        title: "עושים היסטוריה",
        titleEn: "Osim Historia",
        feedUrl: "https://www.spreaker.com/show/4227531/episodes/feed",
        searchTerm: "עושים+היסטוריה"
    },
    {
        id: 2,
        title: "בזמן שעבדתם",
        titleEn: "Bizman Sheavadtem",
        feedUrl: "https://www.omnycontent.com/d/playlist/2ee97a4e-8795-4260-9648-accf00a38c6a/a5d4b51f-5b9e-43db-84da-ace100c04108/0ab18f83-1327-4f4e-9d7a-ace100c0411f/podcast.rss",
        searchTerm: "בזמן+שעבדתם"
    },
    {
        id: 3,
        title: "אחד ביום",
        titleEn: "Ehad Bayom",
        feedUrl: "https://www.omnycontent.com/d/playlist/2ee97a4e-8795-4260-9648-accf00a38c6a/ac2da21e-2193-4683-bcb5-accf011076ad/409bad89-c4c2-46cb-b69b-accf01152781/podcast.rss",
        searchTerm: "אחד+ביום"
    },
    {
        id: 4,
        title: "עושים טכנולוגיה",
        titleEn: "Osim Technologia",
        feedUrl: "https://www.spreaker.com/show/4231127/episodes/feed",
        searchTerm: "עושים+טכנולוגיה"
    },
    {
        id: 5,
        title: "התשובה עם דורון פישלר",
        titleEn: "Hateshuva",
        feedUrl: "https://www.spreaker.com/show/4228834/episodes/feed",
        searchTerm: "התשובה"
    },
    {
        id: 6,
        title: "Waveform: פודקאסט הטכנולוגיה של MKBHD",
        titleEn: "Waveform MKBHD Podcast",
        feedUrl: "https://feeds.megaphone.fm/STU4418364045",
        searchTerm: "Waveform+MKBHD"
    },
    // YouTube shows as audio: YouTube blocks the server, so these use each show's podcast feed.
    {
        id: 7,
        title: "The Tonight Show Starring Jimmy Fallon",
        titleEn: "The Tonight Show Starring Jimmy Fallon",
        feedUrl: "https://rss.art19.com/the-tonight-show-jimmy-fallon",
        searchTerm: "Tonight+Show+Jimmy+Fallon"
    },
    {
        id: 8,
        title: "Huge If True with Cleo Abram",
        titleEn: "Huge If True with Cleo Abram",
        // Cleo Abram's own audio feed on Spreaker (owner and copyright: Cleo Abram)
        feedUrl: "https://www.spreaker.com/show/6776973/episodes/feed",
        searchTerm: "Huge+If+True+Cleo+Abram",
        // Newer videos saved as audio by the huge-audio GitHub job (see hugeAudio.js)
        extraSource: "huge-audio"
    }
];

function decodeHtmlEntities(str) {
    return (str || "")
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
        .replace(/<[^>]+>/g, " ")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;|&apos;/gi, "'")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/[\u200E\u200F\u202A-\u202E\uFEFF]/g, "");
}

// Clean titles for phone IVR speech
export function cleanPodcastTitle(raw) {
    if (!raw) return "Episode";
    let t = decodeHtmlEntities(raw)
        .replace(/\[[^\]]*\]/g, "") // strip [עושים היסטוריה] etc
        .replace(/\(ש\.ח\.?\)/g, "") // strip (ש.ח.)
        .replace(/\|/g, " - ")
        .replace(/[*`#_~]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (t.length > 90) t = t.slice(0, 87).replace(/\s+\S*$/, "") + "...";
    return t || "Episode";
}

export function cleanPodcastDescription(raw) {
    if (!raw) return "";
    let d = decodeHtmlEntities(raw)
        .replace(/https?:\/\/\S+/g, "") // strip raw URLs from show notes
        .replace(/\s+/g, " ")
        .trim();
    if (d.length > 550) {
        d = d.slice(0, 550).replace(/\s+\S*$/, "") + ".";
    }
    return d;
}

/**
 * Trim huge podcast RSS feeds (e.g. 2MB+ Megaphone XML) down to the first N items
 * before passing to rss-parser so CPU & RAM stay minimal on cloud servers.
 */
function trimFeedXml(xmlText, maxItems = 12) {
    if (!xmlText || xmlText.length < 150000) return xmlText;
    let count = 0;
    let idx = 0;
    const lower = xmlText.toLowerCase();
    while (count < maxItems) {
        const pos = lower.indexOf("</item>", idx);
        if (pos === -1) return xmlText;
        idx = pos + 7;
        count++;
    }
    return xmlText.slice(0, idx) + "\n</channel>\n</rss>";
}

function makeEpisodeKey(feedKey, rawGuid, title, audioUrl) {
    const clean = (s) => (s || "").replace(/[.$]/g, "_").trim(); // MongoDB dot/dollar safe key
    if (rawGuid && clean(rawGuid)) return clean(rawGuid).slice(0, 160);
    const cleanTitle = clean(title).slice(0, 80);
    if (cleanTitle) return `${clean(feedKey)}::${cleanTitle}`;
    return clean((audioUrl || "").split("?")[0]).slice(0, 160) || `${clean(feedKey)}::ep`;
}

// Fallback regex XML parser if rss-parser encounters stream or encoding anomalies
function parseFeedXMLRegex(xmlText, feedKey = "feed") {
    const items = [];
    const itemRegex = /<item[\s\S]*?<\/item>/gi;
    let match;
    while ((match = itemRegex.exec(xmlText)) !== null && items.length < 10) {
        const itemBlock = match[0];
        const titleMatch = itemBlock.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const encMatch = itemBlock.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
        const linkMatch = itemBlock.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
        const guidMatch = itemBlock.match(/<guid[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/guid>/i);
        const descMatch = itemBlock.match(/<(?:itunes:summary|description)>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/(?:itunes:summary|description)>/i);
        const pubDateMatch = itemBlock.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);

        const rawUrl = encMatch ? encMatch[1] : (linkMatch ? linkMatch[1] : "");
        const audioUrl = (rawUrl || "").replace(/&amp;/g, "&").trim();
        const rawTitle = titleMatch ? titleMatch[1] : "Episode";
        const rawDesc = descMatch ? descMatch[1] : "";
        const title = cleanPodcastTitle(rawTitle);

        if (audioUrl) {
            items.push({
                index: items.length,
                guid: makeEpisodeKey(feedKey, guidMatch?.[1], title, audioUrl),
                title,
                description: cleanPodcastDescription(rawDesc),
                pubDate: pubDateMatch ? pubDateMatch[1] : "",
                audioUrl
            });
        }
    }
    return items;
}

// In-memory cache for parsed feeds (refreshed every 20 minutes)
const feedCache = new Map();
const CACHE_TTL_MS = 20 * 60 * 1000;

// Redirect resolution cache (Podtrac -> pdst -> pscrb -> Megaphone/CDN)
const resolvedUrlCache = new Map();
const inFlightResolutions = new Map();
const RESOLVED_TTL_MS = 30 * 60 * 1000;

export async function resolveDirectAudioUrl(url) {
    if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) return url;
    if (/^https?:\/\/(www\.)?(youtube\.com\/watch|youtu\.be\/)/i.test(url)) {
        return resolveYouTubeAudioStream(url);
    }

    const cached = resolvedUrlCache.get(url);
    if (cached && (Date.now() - cached.timestamp < RESOLVED_TTL_MS)) {
        return cached.finalUrl;
    }

    if (inFlightResolutions.has(url)) {
        return inFlightResolutions.get(url);
    }

    const promise = (async () => {
        const t0 = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        try {
            const res = await fetch(url, {
                method: "GET",
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    "Range": "bytes=0-0"
                },
                redirect: "follow",
                signal: controller.signal
            });
            const finalUrl = (res.ok || res.status === 206) && res.url ? res.url : url;
            try { controller.abort(); } catch (_) {}
            clearTimeout(timer);
            const now = Date.now();
            resolvedUrlCache.set(url, { finalUrl, timestamp: now });
            resolvedUrlCache.set(finalUrl, { finalUrl, timestamp: now });
            console.log(`[Podcast] 🔗 CDN resolved in ${now - t0}ms -> ${finalUrl.slice(0, 80)}`);
            return finalUrl;
        } catch (err) {
            clearTimeout(timer);
            console.warn(`[Podcast] ⚠️ CDN redirect resolution failed in ${Date.now() - t0}ms: ${err.message}`);
            recordFailure("PODCAST_REDIRECT", `Failed resolving audio redirect`, { detail: `${url.slice(0, 80)} -> ${err.message}` });
            return url;
        } finally {
            inFlightResolutions.delete(url);
        }
    })();

    inFlightResolutions.set(url, promise);
    return promise;
}

export function getCachedPodcastAudioFilename(podcastId, episode) {
    const audioFilename = `podcast_${podcastId}.mp3`;
    const audioPath = path.resolve(CONFIG.DOWNLOAD_DIR, audioFilename);
    if (!fs.existsSync(audioPath) || fs.statSync(audioPath).size < 50000) {
        return null;
    }
    const metaPath = path.resolve(CONFIG.DOWNLOAD_DIR, `podcast_${podcastId}.json`);
    if (fs.existsSync(metaPath) && episode) {
        try {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
            if (meta.title && episode.title && meta.title !== episode.title && meta.url !== episode.audioUrl) {
                return null;
            }
        } catch (_) {}
    }
    return audioFilename;
}

function mapParsedItems(parsedItems, feedKey) {
    return (parsedItems || []).slice(0, 10).map((item, idx) => {
        const title = cleanPodcastTitle(item.title);
        const audioUrl = (item.enclosure?.url || item.link || "").replace(/&amp;/g, "&").trim();
        return {
            index: idx,
            guid: makeEpisodeKey(feedKey, item.guid || item.id, title, audioUrl),
            title,
            description: cleanPodcastDescription(item.contentSnippet || item.summary || item.content || ""),
            pubDate: item.pubDate,
            audioUrl
        };
    }).filter(ep => ep.audioUrl);
}

/**
 * Fetches & parses up to 10 episodes for ANY RSS podcast feed URL (built-in or custom)
 */
export async function getPodcastEpisodesByFeedUrl(feedUrl, label = "Custom Podcast") {
    if (!feedUrl) return [];
    const cacheKey = feedUrl.trim();
    const cached = feedCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        console.log(`[Podcast] 📡 Feed "${label}" -> ${cached.episodes.length} eps (cache=HIT)`);
        return cached.episodes;
    }

    const t0 = Date.now();
    try {
        let episodes = [];

        try {
            const res = await fetch(cacheKey, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    "Accept": "application/rss+xml, application/xml, text/xml, */*"
                },
                signal: AbortSignal.timeout(8000)
            });
            if (res.ok) {
                const rawXml = await res.text();
                const xmlText = trimFeedXml(rawXml, 12);
                if (parser) {
                    try {
                        const parsed = await parser.parseString(xmlText);
                        episodes = mapParsedItems(parsed?.items, label);
                    } catch (_) {
                        episodes = parseFeedXMLRegex(xmlText, label);
                    }
                } else {
                    episodes = parseFeedXMLRegex(xmlText, label);
                }
            }
        } catch (fetchErr) {
            console.warn(`[Podcast] Direct fetch error for ${label}:`, fetchErr.message);
        }

        if (episodes.length === 0 && parser) {
            try {
                const parsed = await Promise.race([
                    parser.parseURL(cacheKey),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("parseURL timeout")), 6000))
                ]);
                episodes = mapParsedItems(parsed?.items, label);
            } catch (pErr) {
                console.warn(`[Podcast] parseURL fallback error for ${label}:`, pErr.message);
            }
        }

        if (episodes.length > 0) {
            feedCache.set(cacheKey, { timestamp: Date.now(), episodes });
            console.log(`[Podcast] 📡 Feed "${label}" fetched ${episodes.length} eps in ${Date.now() - t0}ms (cache=MISS)`);
            return episodes;
        }

        if (cached && cached.episodes?.length > 0) {
            console.warn(`[Podcast] Returning stale feed cache for ${label}`);
            return cached.episodes;
        }
        recordFailure("PODCAST_RSS", `Returned 0 episodes for ${label}`, { detail: cacheKey });
        return [];
    } catch (err) {
        console.error(`Failed to fetch podcast ${label}:`, err.message);
        recordFailure("PODCAST_RSS", `Failed fetching RSS for ${label}`, { detail: err.message });
        return cached?.episodes || [];
    }
}

export async function getPodcastEpisodes(podcastId) {
    const podcast = PODCAST_CATALOG.find(p => p.id === parseInt(podcastId));
    if (!podcast) return [];
    if (podcast.extraSource === "huge-audio") {
        const [saved, official] = await Promise.all([
            getHugeAudioEpisodes(),
            getPodcastEpisodesByFeedUrl(podcast.feedUrl, podcast.titleEn)
        ]);
        const cleaned = saved.map(ep => ({ ...ep, title: cleanPodcastTitle(ep.title), description: cleanPodcastDescription(ep.description) }));
        return mergeEpisodeLists(cleaned, official);
    }
    return getPodcastEpisodesByFeedUrl(podcast.feedUrl, podcast.titleEn);
}

/** Newest first, one copy of each title (the first list wins on duplicates). */
export function mergeEpisodeLists(primary = [], secondary = []) {
    const norm = (t) => (t || "").toLowerCase().replace(/[^a-z0-9\u0590-\u05ff]+/g, " ").trim();
    const seen = new Set();
    const merged = [];
    for (const ep of [...primary, ...secondary]) {
        const key = norm(ep.title);
        if (key && seen.has(key)) continue;
        seen.add(key);
        merged.push(ep);
    }
    const time = (ep) => { const t = Date.parse(ep.pubDate || ""); return Number.isNaN(t) ? 0 : t; };
    return merged
        .sort((a, b) => time(b) - time(a))
        .map((ep, idx) => ({ ...ep, index: idx }));
}

/**
 * Search Apple Podcasts / iTunes directory (free, no API key) and return feeds with RSS URLs
 */
export async function searchITunesPodcasts(query, limit = 5) {
    const cleanQ = (query || "").trim();
    if (!cleanQ) return [];
    try {
        const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=${limit}&term=${encodeURIComponent(cleanQ)}`;
        const res = await fetch(url, {
            headers: { "Accept": "application/json", "User-Agent": "VoiceOS/10.1" },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) throw new Error(`iTunes HTTP ${res.status}`);
        const data = await res.json();
        return (data.results || [])
            .filter(r => r.feedUrl && r.collectionName)
            .map(r => ({
                title: r.collectionName.replace(/[*<>`]/g, "").trim(),
                artist: (r.artistName || "").replace(/[*<>`]/g, "").trim(),
                feedUrl: r.feedUrl.trim()
            }));
    } catch (err) {
        console.error(`[Podcast] ❌ iTunes search error for "${cleanQ}":`, err.message);
        recordFailure("ITUNES_SEARCH", err.message, { detail: cleanQ });
        return [];
    }
}

/**
 * Resolve a YouTube @handle, creator name, or channel URL to matching { channelId, title } via public YouTube pages (no API key)
 */
export async function searchYouTubeChannels(query, limit = 5) {
    const cleanQ = (query || "").trim();
    if (!cleanQ) return [];
    const results = [];

    try {
        // Direct channel ID provided
        const directIdMatch = cleanQ.match(/\b(UC[a-zA-Z0-9_-]{22})\b/);
        if (directIdMatch) {
            return [{ channelId: directIdMatch[1], title: cleanQ }];
        }

        // @handle shortcut if single word or starts with @
        if (cleanQ.startsWith("@") || !cleanQ.includes(" ")) {
            const handle = cleanQ.startsWith("@") ? cleanQ : `@${cleanQ}`;
            const handleRes = await fetch(`https://www.youtube.com/${handle}`, {
                headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36" },
                signal: AbortSignal.timeout(5000)
            });
            if (handleRes.ok) {
                const html = await handleRes.text();
                const idMatch = html.match(/"externalId":"(UC[a-zA-Z0-9_-]{22})"/) || html.match(/channel_id=(UC[a-zA-Z0-9_-]{22})/);
                const titleMatch = html.match(/<meta property="og:title" content="([^"]+)"/i);
                if (idMatch) {
                    results.push({
                        channelId: idMatch[1],
                        title: decodeHtmlEntities(titleMatch?.[1] || cleanQ)
                    });
                }
            }
        }

        // General YouTube channel search page (sp=EgIQAg%3D%3D filters strictly to Channels)
        if (results.length === 0) {
            const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQ)}&sp=EgIQAg%253D%253D`;
            const res = await fetch(url, {
                headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36" },
                signal: AbortSignal.timeout(6000)
            });
            if (res.ok) {
                const html = await res.text();
                for (const m of html.matchAll(/"channelRenderer":\{"channelId":"(UC[a-zA-Z0-9_-]{22})","title":\{"simpleText":"([^"]+)"/g)) {
                    if (!results.some(x => x.channelId === m[1])) {
                        results.push({ channelId: m[1], title: decodeHtmlEntities(m[2]) });
                        if (results.length >= limit) break;
                    }
                }
            }
        }
    } catch (err) {
        console.warn(`[YouTube] ⚠️ Channel lookup error for "${cleanQ}":`, err.message);
        recordFailure("YOUTUBE_SEARCH", err.message, { detail: cleanQ });
    }
    return results;
}

/**
 * Fetch newest uploads from YouTube's free public Atom RSS feed (youtube.com/feeds/videos.xml)
 */
export async function getYouTubeChannelVideos(channelId, label = "YouTube Channel") {
    if (!channelId) return [];
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
    const cached = feedCache.get(feedUrl);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        return cached.episodes;
    }

    try {
        const res = await fetch(feedUrl, {
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36" },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) throw new Error(`YouTube RSS HTTP ${res.status}`);
        const xmlText = await res.text();
        const videos = [];
        const entryRx = /<entry>[\s\S]*?<\/entry>/gi;
        let m;
        while ((m = entryRx.exec(xmlText)) !== null && videos.length < 10) {
            const block = m[0];
            const vidMatch = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i);
            const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
            const pubMatch = block.match(/<published>([^<]+)<\/published>/i);
            const descMatch = block.match(/<media:description>([\s\S]*?)<\/media:description>/i);
            const videoId = vidMatch?.[1]?.trim();
            if (videoId) {
                const title = cleanPodcastTitle(titleMatch?.[1] || "Video");
                videos.push({
                    index: videos.length,
                    guid: `yt_${videoId}`,
                    title,
                    description: cleanPodcastDescription(descMatch?.[1] || ""),
                    pubDate: pubMatch?.[1] || "",
                    audioUrl: `https://www.youtube.com/watch?v=${videoId}`,
                    isYouTube: true
                });
            }
        }
        if (videos.length > 0) {
            feedCache.set(feedUrl, { timestamp: Date.now(), episodes: videos });
        }
        return videos;
    } catch (err) {
        console.error(`[YouTube] ❌ RSS error for ${label} (${channelId}):`, err.message);
        recordFailure("YOUTUBE_RSS", err.message, { detail: channelId });
        return cached?.episodes || [];
    }
}

/**
 * Lightweight optional feed metadata sync (no heavy MP3 downloads so Render stays under 5GB limit).
 */
export async function syncLatestPodcastEpisodes() {
    console.log("[Podcast Sync] ℹ️ Lightweight on-demand streaming active (0MB startup MP3 pre-download).");
}
