import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import { CONFIG } from "../config.js";
import { generateTTS, VOICES } from "./tts.js";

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
    }
];

// Clean titles for phone IVR speech
export function cleanPodcastTitle(raw) {
    if (!raw) return "Episode";
    let t = raw
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
        .replace(/<[^>]+>/g, "")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/&nbsp;/g, " ")
        .replace(/[\u200E\u200F\u202A-\u202E\uFEFF]/g, "")
        .replace(/\[[^\]]*\]/g, "") // strip [עושים היסטוריה] etc
        .replace(/\(ש\.ח\.?\)/g, "") // strip (ש.ח.)
        .replace(/\s+/g, " ")
        .trim();
    if (t.length > 75) t = t.slice(0, 72) + "...";
    return t || "Episode";
}

// Fallback regex XML parser if rss-parser encounters stream or encoding anomalies
function parseFeedXMLRegex(xmlText) {
    const items = [];
    const itemRegex = /<item[\s\S]*?<\/item>/gi;
    let match;
    while ((match = itemRegex.exec(xmlText)) !== null && items.length < 10) {
        const itemBlock = match[0];
        const titleMatch = itemBlock.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
        const encMatch = itemBlock.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
        const linkMatch = itemBlock.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
        const pubDateMatch = itemBlock.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);

        const rawUrl = encMatch ? encMatch[1] : (linkMatch ? linkMatch[1] : "");
        const audioUrl = (rawUrl || "").replace(/&amp;/g, "&").trim();
        const rawTitle = titleMatch ? titleMatch[1] : "Episode";

        if (audioUrl) {
            items.push({
                index: items.length,
                title: cleanPodcastTitle(rawTitle),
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

export async function getPodcastEpisodes(podcastId) {
    const podcast = PODCAST_CATALOG.find(p => p.id === parseInt(podcastId));
    if (!podcast) return [];

    const cached = feedCache.get(podcast.id);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        return cached.episodes;
    }

    try {
        let feedUrl = podcast.feedUrl;
        let episodes = [];

        // Fetch with browser User-Agent to bypass Cloudflare / CDN anti-bot checks on podcast hosts
        try {
            const res = await fetch(feedUrl, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    "Accept": "application/rss+xml, application/xml, text/xml, */*"
                }
            });
            if (res.ok) {
                const xmlText = await res.text();
                try {
                    const parsed = await parser.parseString(xmlText);
                    if (parsed && parsed.items && parsed.items.length > 0) {
                        episodes = parsed.items.slice(0, 10).map((item, idx) => ({
                            index: idx,
                            title: cleanPodcastTitle(item.title),
                            pubDate: item.pubDate,
                            audioUrl: (item.enclosure?.url || item.link || "").replace(/&amp;/g, "&")
                        })).filter(ep => ep.audioUrl);
                    }
                } catch (_) {
                    // Fallback to regex parsing if xml parser fails
                    episodes = parseFeedXMLRegex(xmlText);
                }
            }
        } catch (fetchErr) {
            console.warn(`[Podcast] Direct fetch error for ${podcast.titleEn}:`, fetchErr.message);
        }

        // Secondary fallback if direct fetch was blocked
        if (episodes.length === 0) {
            try {
                const parsed = await parser.parseURL(feedUrl);
                if (parsed && parsed.items) {
                    episodes = parsed.items.slice(0, 10).map((item, idx) => ({
                        index: idx,
                        title: cleanPodcastTitle(item.title),
                        pubDate: item.pubDate,
                        audioUrl: (item.enclosure?.url || item.link || "").replace(/&amp;/g, "&")
                    })).filter(ep => ep.audioUrl);
                }
            } catch (pErr) {
                console.warn(`[Podcast] parseURL fallback error for ${podcast.titleEn}:`, pErr.message);
            }
        }

        // Check if latest episode is cached on local disk
        const cachedAudio = path.resolve(CONFIG.DOWNLOAD_DIR, `podcast_${podcast.id}.mp3`);
        if (episodes.length > 0 && fs.existsSync(cachedAudio) && fs.statSync(cachedAudio).size > 100000) {
            episodes[0].isCached = true;
            episodes[0].localFile = `podcast_${podcast.id}.mp3`;
            episodes[0].audioUrl = `${CONFIG.BASE_URL}/audio/podcast_${podcast.id}.mp3`;
        }

        if (episodes.length > 0) {
            feedCache.set(podcast.id, {
                timestamp: Date.now(),
                episodes
            });
        }

        return episodes;
    } catch (err) {
        console.error(`Failed to fetch podcast ${podcast.title}:`, err.message);
        return [];
    }
}

/**
 * Downloads a podcast episode via FFmpeg with -vn (video stripping) and -c:a copy
 */
function downloadPodcastEpisode(url, outputPath) {
    return new Promise((resolve, reject) => {
        const child = spawn("ffmpeg", [
            "-y",
            "-user_agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "5",
            "-i", url,
            "-vn",
            "-c:a", "copy",
            outputPath
        ]);

        child.on("close", (code) => {
            if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 10000) {
                resolve(true);
            } else {
                // Fallback transcode if direct copy fails on non-standard stream
                console.warn(`[Podcast Sync] -c:a copy returned ${code}, attempting fallback transcode...`);
                const transcodeChild = spawn("ffmpeg", [
                    "-y",
                    "-user_agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                    "-i", url,
                    "-vn",
                    "-c:a", "libmp3lame",
                    "-q:a", "4",
                    outputPath
                ]);
                transcodeChild.on("close", (tCode) => {
                    if (tCode === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 10000) {
                        resolve(true);
                    } else {
                        reject(new Error("ffmpeg transcode exit code " + tCode));
                    }
                });
                transcodeChild.on("error", reject);
            }
        });

        child.on("error", reject);
    });
}

/**
 * Background Service: Caches the single latest episode of each podcast to local disk.
 * Drops any video/cover art stream (-vn -c:a copy) for instant 0ms streaming & seeking.
 * When a new episode is detected, overwrites the old one so disk space is strictly bounded.
 */
export async function syncLatestPodcastEpisodes() {
    console.log("[Podcast Sync] 🔄 Checking and syncing latest podcast episodes to local disk cache...");
    for (const podcast of PODCAST_CATALOG) {
        try {
            const episodes = await getPodcastEpisodes(podcast.id);
            if (!episodes || episodes.length === 0) continue;

            const latestEp = episodes[0];
            const metaFilename = `podcast_${podcast.id}.json`;
            const audioFilename = `podcast_${podcast.id}.mp3`;
            const metaPath = path.resolve(CONFIG.DOWNLOAD_DIR, metaFilename);
            const audioPath = path.resolve(CONFIG.DOWNLOAD_DIR, audioFilename);

            let needDownload = true;
            if (fs.existsSync(metaPath) && fs.existsSync(audioPath) && fs.statSync(audioPath).size > 100000) {
                try {
                    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
                    if (meta.url === latestEp.audioUrl && meta.title === latestEp.title) {
                        needDownload = false;
                    }
                } catch (_) {}
            }

            if (needDownload) {
                console.log(`[Podcast Sync] 📥 Downloading latest episode for ${podcast.titleEn} ("${latestEp.title}")...`);
                await downloadPodcastEpisode(latestEp.audioUrl, audioPath);
                fs.writeFileSync(metaPath, JSON.stringify({
                    id: podcast.id,
                    title: latestEp.title,
                    titleEn: podcast.titleEn,
                    url: latestEp.audioUrl,
                    pubDate: latestEp.pubDate,
                    updated: Date.now()
                }, null, 2));
                console.log(`[Podcast Sync] ✅ Successfully cached ${podcast.titleEn} to ${audioFilename} (${(fs.statSync(audioPath).size / 1024 / 1024).toFixed(1)} MB)`);
            }

            // Pre-warm the static TTS announcement prompts for this latest episode (Jenny in English, Hila in Hebrew)
            const enPrompt = `Episode: ${latestEp.title}. Press 5 to play, 6 for next episode, 4 for previous episode, Star for menu.`;
            const hePrompt = `פרק: ${latestEp.title}. לחץ 5 להאזנה, 6 לפרק הבא, 4 לקודם, כוכבית לתפריט.`;
            generateTTS(enPrompt, { isDynamic: false, voice: VOICES.ENGLISH.Jenny }).catch(() => {});
            generateTTS(hePrompt, { isDynamic: false, voice: VOICES.HEBREW.Hila }).catch(() => {});
        } catch (err) {
            console.error(`[Podcast Sync] ❌ Failed syncing ${podcast.titleEn}:`, err.message);
        }
    }
    console.log("[Podcast Sync] ✨ Podcast episode sync completed.");
}
