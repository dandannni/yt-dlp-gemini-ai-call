import { spawn } from "child_process";
import { Readable } from "stream";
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
        const descMatch = itemBlock.match(/<(?:itunes:summary|description)>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/(?:itunes:summary|description)>/i);
        const pubDateMatch = itemBlock.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);

        const rawUrl = encMatch ? encMatch[1] : (linkMatch ? linkMatch[1] : "");
        const audioUrl = (rawUrl || "").replace(/&amp;/g, "&").trim();
        const rawTitle = titleMatch ? titleMatch[1] : "Episode";
        const rawDesc = descMatch ? descMatch[1] : "";

        if (audioUrl) {
            items.push({
                index: items.length,
                title: cleanPodcastTitle(rawTitle),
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

    const cached = resolvedUrlCache.get(url);
    if (cached && (Date.now() - cached.timestamp < RESOLVED_TTL_MS)) {
        return cached.finalUrl;
    }

    if (inFlightResolutions.has(url)) {
        return inFlightResolutions.get(url);
    }

    const promise = (async () => {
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
            resolvedUrlCache.set(url, { finalUrl, timestamp: Date.now() });
            return finalUrl;
        } catch (_) {
            clearTimeout(timer);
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

        // Fetch with browser User-Agent + 8s timeout so Twilio webhooks never hang
        try {
            const res = await fetch(feedUrl, {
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
                        if (parsed && parsed.items && parsed.items.length > 0) {
                            episodes = parsed.items.slice(0, 10).map((item, idx) => ({
                                index: idx,
                                title: cleanPodcastTitle(item.title),
                                description: cleanPodcastDescription(item.contentSnippet || item.summary || item.content || ""),
                                pubDate: item.pubDate,
                                audioUrl: (item.enclosure?.url || item.link || "").replace(/&amp;/g, "&").trim()
                            })).filter(ep => ep.audioUrl);
                        }
                    } catch (_) {
                        episodes = parseFeedXMLRegex(xmlText);
                    }
                } else {
                    episodes = parseFeedXMLRegex(xmlText);
                }
            }
        } catch (fetchErr) {
            console.warn(`[Podcast] Direct fetch error for ${podcast.titleEn}:`, fetchErr.message);
        }

        // Secondary fallback if direct fetch failed and rss-parser is loaded
        if (episodes.length === 0 && parser) {
            try {
                const parsed = await Promise.race([
                    parser.parseURL(feedUrl),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("parseURL timeout")), 6000))
                ]);
                if (parsed && parsed.items) {
                    episodes = parsed.items.slice(0, 10).map((item, idx) => ({
                        index: idx,
                        title: cleanPodcastTitle(item.title),
                        description: cleanPodcastDescription(item.contentSnippet || item.summary || item.content || ""),
                        pubDate: item.pubDate,
                        audioUrl: (item.enclosure?.url || item.link || "").replace(/&amp;/g, "&").trim()
                    })).filter(ep => ep.audioUrl);
                }
            } catch (pErr) {
                console.warn(`[Podcast] parseURL fallback error for ${podcast.titleEn}:`, pErr.message);
            }
        }

        if (episodes.length > 0) {
            feedCache.set(podcast.id, {
                timestamp: Date.now(),
                episodes
            });
            return episodes;
        }

        // Return stale cache rather than failing if feed temporarily errored
        if (cached && cached.episodes?.length > 0) {
            console.warn(`[Podcast] Returning stale feed cache for ${podcast.titleEn}`);
            return cached.episodes;
        }
        return [];
    } catch (err) {
        console.error(`Failed to fetch podcast ${podcast.title}:`, err.message);
        return cached?.episodes || [];
    }
}

/**
 * Downloads & compactly transcodes a podcast episode into clean 16kHz mono telephone MP3
 * (strips cover art and shrinks 140MB files to ~18MB so Render free tier never OOMs).
 */
async function downloadPodcastEpisode(url, outputPath) {
    const tempPath = `${outputPath}.tmp`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000); // 120s max

    try {
        const directUrl = await resolveDirectAudioUrl(url);
        const res = await fetch(directUrl, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                "Accept": "*/*"
            },
            redirect: "follow",
            signal: controller.signal
        });

        if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }

        await new Promise((resolve, reject) => {
            const ff = spawn("ffmpeg", [
                "-y",
                "-probesize", "65536",
                "-analyzeduration", "1000000",
                "-i", "pipe:0",
                "-vn",
                "-map", "0:a:0",
                "-c:a", "libmp3lame",
                "-b:a", "32k",
                "-ac", "1",
                "-ar", "16000",
                "-f", "mp3",
                tempPath
            ]);

            ff.stdin.on("error", () => {});
            ff.stderr.on("data", () => {});

            const nodeStream = Readable.fromWeb(res.body);
            nodeStream.on("error", (err) => {
                try { ff.kill("SIGKILL"); } catch (_) {}
                reject(err);
            });
            nodeStream.pipe(ff.stdin);

            ff.on("error", reject);
            ff.on("close", (code) => {
                if (code === 0 && fs.existsSync(tempPath) && fs.statSync(tempPath).size > 50000) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg podcast transcode failed (code ${code})`));
                }
            });
        });

        clearTimeout(timeout);

        if (fs.existsSync(outputPath)) {
            try { fs.unlinkSync(outputPath); } catch (_) {}
        }
        fs.renameSync(tempPath, outputPath);
        return true;
    } catch (err) {
        clearTimeout(timeout);
        try { controller.abort(); } catch (_) {}
        try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
        throw err;
    }
}

let isSyncRunning = false;

/**
 * Background Service: Sequentially caches the compact latest episode of each podcast to disk.
 * Sequential execution + 32kbps telephone transcoding avoids Render 512MB OOM crashes.
 */
export async function syncLatestPodcastEpisodes() {
    if (isSyncRunning) return;
    isSyncRunning = true;
    console.log("[Podcast Sync] 🔄 Checking and syncing latest podcast episodes to compact disk cache...");

    try {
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
                if (fs.existsSync(metaPath) && fs.existsSync(audioPath) && fs.statSync(audioPath).size > 50000) {
                    try {
                        const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
                        if (meta.url === latestEp.audioUrl && meta.title === latestEp.title && meta.compact === true) {
                            needDownload = false;
                        }
                    } catch (_) {}
                }

                if (needDownload) {
                    console.log(`[Podcast Sync] 📥 Downloading & optimizing latest episode for ${podcast.titleEn} ("${latestEp.title}")...`);
                    await downloadPodcastEpisode(latestEp.audioUrl, audioPath);
                    fs.writeFileSync(metaPath, JSON.stringify({
                        id: podcast.id,
                        title: latestEp.title,
                        titleEn: podcast.titleEn,
                        url: latestEp.audioUrl,
                        pubDate: latestEp.pubDate,
                        compact: true,
                        updated: Date.now()
                    }, null, 2));
                    console.log(`[Podcast Sync] ✅ Cached ${podcast.titleEn} (${(fs.statSync(audioPath).size / 1024 / 1024).toFixed(1)} MB)`);
                }

                // Pre-warm static TTS announcement prompts for this latest episode in both modes
                const enPrompt = `Episode 1. Press 5 to play, 6 for next episode, 4 for previous episode, 8 for details, Star for menu.`;
                const hePrompt = `פרק 1. לחץ 5 להאזנה, 6 לפרק הבא, 4 לקודם, 8 לפרטים, כוכבית לתפריט.`;
                generateTTS(latestEp.title, { isDynamic: false, hebrew_voice: VOICES.HEBREW.Hila, english_voice: VOICES.ENGLISH.Jenny }).catch(() => {});
                generateTTS(enPrompt, { isDynamic: false, voice: VOICES.ENGLISH.Jenny }).catch(() => {});
                generateTTS(hePrompt, { isDynamic: false, voice: VOICES.HEBREW.Hila }).catch(() => {});
            } catch (err) {
                console.error(`[Podcast Sync] ❌ Failed syncing ${podcast.titleEn}:`, err.message);
            }
        }
        console.log("[Podcast Sync] ✨ Podcast episode sync completed.");
    } finally {
        isSyncRunning = false;
    }
}
