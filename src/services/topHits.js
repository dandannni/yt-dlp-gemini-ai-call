// ==============================================================================
// Auto-Updating "Spotify Global Top Streamed Hits" Chart Service
// Refreshes global top hits every 24h from public chart feeds (~10KB/day),
// links pre-cached local MP3 files when titles match, and persists in DB.
// ==============================================================================
import fs from "fs";
import path from "path";
import { getSystemConfig, setSystemConfig } from "../db.js";

const CONFIG_DOC_ID = "spotify_top_hits";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CHECK_TIMER_MS = 12 * 60 * 60 * 1000;      // Background check every 12 hours

export const DEFAULT_TOP_HITS_TRACKS = [
    { title: "David Guetta & Bebe Rexha - I'm Good (Blue)", file: "david_guetta_im_good_blue.mp3" },
    { title: "The Chainsmokers ft Daya - Don't Let Me Down", file: "chainsmokers_dont_let_me_down.mp3" },
    { title: "Billie Eilish - Birds of a Feather", file: "billie_eilish_birds_of_a_feather.mp3" },
    { title: "Sabrina Carpenter - Espresso", file: "sabrina_carpenter_espresso.mp3" },
    { title: "The Weeknd - Blinding Lights", file: "the_weeknd_blinding_lights.mp3" },
    { title: "Post Malone ft Morgan Wallen - I Had Some Help", file: "post_malone_i_had_some_help.mp3" },
    { title: "Teddy Swims - Lose Control", file: "teddy_swims_lose_control.mp3" },
    { title: "Benson Boone - Beautiful Things", file: "benson_boone_beautiful_things.mp3" },
    { title: "Hozier - Too Sweet", file: "hozier_too_sweet.mp3" },
    { title: "Dua Lipa - Illusion", file: "dua_lipa_illusion.mp3" },
    { title: "Coldplay - Viva La Vida", file: "coldplay_viva_la_vida.mp3" },
    { title: "Harry Styles - As It Was", file: "harry_styles_as_it_was.mp3" }
];

let memoryChart = {
    tracks: [...DEFAULT_TOP_HITS_TRACKS],
    updatedAt: 0,
    source: "builtin"
};
let refreshInFlight = null;
let localTrackFiles = null;

function getLocalTrackFiles() {
    if (localTrackFiles) return localTrackFiles;
    try {
        const dir = path.resolve("public/tracks");
        if (fs.existsSync(dir)) {
            localTrackFiles = fs.readdirSync(dir).filter(f => f.endsWith(".mp3"));
            return localTrackFiles;
        }
    } catch (_) {}
    localTrackFiles = [];
    return localTrackFiles;
}

function matchCachedFileForTitle(title) {
    const tokens = String(title || "")
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter(t => t.length >= 3);
    if (tokens.length < 2) return null;
    for (const fn of getLocalTrackFiles()) {
        const norm = fn.toLowerCase().replace(/_/g, " ").replace(".mp3", "");
        const matched = tokens.filter(t => norm.includes(t)).length;
        if (matched >= Math.min(3, tokens.length)) {
            return fn;
        }
    }
    return null;
}

function cleanTrackTitle(artist, song) {
    const cleanSong = String(song || "").replace(/\s*\(feat\..*?\)/gi, "").trim();
    const cleanArtist = String(artist || "").trim();
    if (!cleanSong) return "";
    return cleanArtist ? `${cleanArtist} - ${cleanSong}` : cleanSong;
}

async function fetchChartCandidates(timeoutMs = 5000) {
    const out = [];
    const seen = new Set();
    const pushUnique = (artist, song) => {
        const title = cleanTrackTitle(artist, song);
        const key = title.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (!title || key.length < 4 || seen.has(key)) return;
        seen.add(key);
        out.push({ title, file: matchCachedFileForTitle(title) });
    };

    const [deezerRes, itunesRes] = await Promise.allSettled([
        fetch("https://api.deezer.com/chart/0/tracks?limit=15", {
            signal: AbortSignal.timeout(timeoutMs),
            headers: { Accept: "application/json" }
        }),
        fetch("https://itunes.apple.com/us/rss/topsongs/limit=15/json", {
            signal: AbortSignal.timeout(timeoutMs),
            headers: { Accept: "application/json" }
        })
    ]);

    if (deezerRes.status === "fulfilled" && deezerRes.value.ok) {
        try {
            const data = await deezerRes.value.json();
            for (const t of data?.data || []) {
                pushUnique(t?.artist?.name, t?.title_short || t?.title);
            }
        } catch (_) {}
    }

    if (itunesRes.status === "fulfilled" && itunesRes.value.ok) {
        try {
            const data = await itunesRes.value.json();
            const entries = Array.isArray(data?.feed?.entry) ? data.feed.entry : [];
            for (const e of entries) {
                pushUnique(e?.["im:artist"]?.label, e?.["im:name"]?.label);
            }
        } catch (_) {}
    }

    return out.slice(0, 15);
}

export async function refreshSpotifyTopHits(force = false) {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
        try {
            const existingDoc = await getSystemConfig(CONFIG_DOC_ID, null);
            const existingUpdated = Number(existingDoc?.updatedAtTs || 0);
            if (!force && existingDoc?.tracks?.length >= 5) {
                memoryChart = {
                    tracks: existingDoc.tracks,
                    updatedAt: existingUpdated,
                    source: existingDoc.source || "db"
                };
                if ((Date.now() - existingUpdated) < REFRESH_INTERVAL_MS) {
                    return memoryChart;
                }
            }

            if (!force && memoryChart.updatedAt && (Date.now() - memoryChart.updatedAt) < REFRESH_INTERVAL_MS) {
                return memoryChart;
            }

            const fetched = await fetchChartCandidates();
            if (fetched.length >= 5) {
                const now = Date.now();
                memoryChart = {
                    tracks: fetched,
                    updatedAt: now,
                    source: "live-charts"
                };
                await setSystemConfig(CONFIG_DOC_ID, {
                    tracks: fetched,
                    updatedAtTs: now,
                    source: "live-charts"
                }).catch(() => {});
                console.log(`[TopHits] 🔄 Refreshed ${fetched.length} global top chart hits (top: "${fetched[0]?.title}")`);
            }
            return memoryChart;
        } finally {
            refreshInFlight = null;
        }
    })();

    return refreshInFlight;
}

export async function getSpotifyTopHitsTracks() {
    if (!memoryChart.updatedAt || (Date.now() - memoryChart.updatedAt) >= REFRESH_INTERVAL_MS) {
        const existingDoc = await getSystemConfig(CONFIG_DOC_ID, null).catch(() => null);
        if (existingDoc?.tracks?.length >= 5) {
            memoryChart = {
                tracks: existingDoc.tracks,
                updatedAt: Number(existingDoc.updatedAtTs || 0),
                source: existingDoc.source || "db"
            };
        }
        if ((Date.now() - (memoryChart.updatedAt || 0)) >= REFRESH_INTERVAL_MS) {
            await Promise.race([
                refreshSpotifyTopHits(false),
                new Promise(resolve => setTimeout(() => resolve(memoryChart), 1200))
            ]);
        }
    }
    return {
        tracks: memoryChart.tracks.length ? memoryChart.tracks : DEFAULT_TOP_HITS_TRACKS,
        updatedAt: memoryChart.updatedAt,
        source: memoryChart.source
    };
}

export function startTopHitsAutoUpdater() {
    refreshSpotifyTopHits(false).catch(() => {});
    const timer = setInterval(() => {
        refreshSpotifyTopHits(false).catch(() => {});
    }, CHECK_TIMER_MS);
    if (typeof timer.unref === "function") timer.unref();
}
