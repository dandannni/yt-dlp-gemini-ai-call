import fs from "fs";
import path from "path";
import { MongoClient, GridFSBucket, ObjectId } from "mongodb";
import { CONFIG, normalizePhone, resolveSafeFilePath } from "./config.js";

const LOCAL_DB_FILE = process.env.LOCAL_DB_FILE || "bot_database.json";
let mongoClient = null;
let dbInstance = null;
let usersCollection = null;
let systemConfigCollection = null;
let gridFSBucket = null;
let isMongoConnected = false;

let cachedVerifiedCallers = Array.from(
    new Set((CONFIG.VERIFIED_CALLERS || []).map(normalizePhone).filter(Boolean))
);
let cachedAppSettings = { whatsNewEnabled: true };
let cachedAdminAuth = { pins: {} };

// Default template for a new user
export function getDefaultUserData(phone) {
    return {
        phone,
        music_history: [],
        chat_history: [],
        saved_chats: [],
        likes: [],
        playlists: {
            "Favorites": [],
            "Workout": [],
            "Chill": [],
            "Driving": []
        },
        custom_podcasts: [],
        youtube_channels: [],
        podcast_progress: {},
        last_podcast: null,
        last_song: null,
        last_chat_at: null,
        voice_notes: [],
        settings: {
            language: "en", // Default to English ('en' | 'he')
            model: "gemini-2.5-flash",
            hebrew_voice: "he-IL-HilaNeural",
            english_voice: "en-US-JennyNeural", // Jenny (female voice) default
            search_engine: "scsearch6:", // Default to SoundCloud search (reliable on cloud servers)
            tts_speed: "+0%",
            podcast_speed: 1.0,
            system_prompt_preset: "default",
            web_search: "on", // Google Search grounding for AI answers ("on" | "off")
            hide_albums_menu: false, // Optional setting to hide Main Menu option 7 (Featured Albums)
            muse_briefings_enabled: true // Play pending Muse briefings once when calling in
        },
        updated_at: new Date()
    };
}

// In-Memory cache with local JSON fallback
let localCache = { users: {}, system_config: {} };

function loadLocalDB() {
    try {
        if (fs.existsSync(LOCAL_DB_FILE)) {
            const data = JSON.parse(fs.readFileSync(LOCAL_DB_FILE, "utf-8"));
            if (data && typeof data === "object") {
                localCache = {
                    users: data.users && typeof data.users === "object" ? data.users : {},
                    system_config: data.system_config && typeof data.system_config === "object" ? data.system_config : {}
                };
            }
        }
    } catch (e) {
        console.error("Local DB read error:", e.message);
    }
}

function saveLocalDB() {
    try {
        fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(localCache, null, 2));
    } catch (e) {
        console.error("Local DB write error:", e.message);
    }
}

/** The connected MongoDB database, or null when running on the local JSON store. */
export function getMongoDb() {
    return isMongoConnected && dbInstance ? dbInstance : null;
}

export function getDatabaseStatus() {
    return { mongoConnected: isMongoConnected };
}

export async function getSystemConfig(id, fallbackDoc = null) {
    if (isMongoConnected && systemConfigCollection) {
        try {
            const doc = await systemConfigCollection.findOne({ _id: id });
            if (doc) {
                localCache.system_config[id] = doc;
                return doc;
            }
        } catch (e) {
            console.error(`Mongo getSystemConfig(${id}) error:`, e.message);
        }
    }
    return localCache.system_config[id] || fallbackDoc;
}

export async function setSystemConfig(id, fields) {
    const doc = { _id: id, ...fields, updatedAt: new Date() };
    localCache.system_config[id] = doc;
    saveLocalDB();

    if (isMongoConnected && systemConfigCollection) {
        try {
            const { _id, ...rest } = doc;
            await systemConfigCollection.updateOne(
                { _id: id },
                { $set: rest },
                { upsert: true }
            );
        } catch (e) {
            console.error(`Mongo setSystemConfig(${id}) error:`, e.message);
        }
    }
    return doc;
}

function sanitizeCallerList(list) {
    return Array.from(new Set((Array.isArray(list) ? list : []).map(normalizePhone).filter(Boolean)));
}

export async function loadVerifiedCallers() {
    const fallbackCallers = sanitizeCallerList(CONFIG.VERIFIED_CALLERS);
    const doc = await getSystemConfig("whitelist", null);
    if (doc && Array.isArray(doc.callers)) {
        cachedVerifiedCallers = sanitizeCallerList(doc.callers);
        return getVerifiedCallers();
    }

    cachedVerifiedCallers = fallbackCallers;
    localCache.system_config.whitelist = { _id: "whitelist", callers: [...fallbackCallers] };
    if (isMongoConnected && systemConfigCollection) {
        await setSystemConfig("whitelist", { callers: [...fallbackCallers] });
    }
    return getVerifiedCallers();
}

export function getVerifiedCallers() {
    return [...cachedVerifiedCallers];
}

export function isCallerVerified(phone) {
    const norm = normalizePhone(phone);
    if (!norm) return false;
    return cachedVerifiedCallers.includes(norm);
}

export async function addVerifiedCaller(phone) {
    const norm = normalizePhone(phone);
    if (!norm) throw new Error("Invalid phone number format. Use E.164 (e.g. +972548498889) or 05...");
    const latest = await getSystemConfig("whitelist", null);
    const current = latest && Array.isArray(latest.callers)
        ? sanitizeCallerList(latest.callers)
        : [...cachedVerifiedCallers];

    const alreadyExists = current.includes(norm);
    const updated = alreadyExists ? current : [...current, norm];
    cachedVerifiedCallers = updated;
    if (!alreadyExists || !latest) {
        await setSystemConfig("whitelist", { callers: updated });
    }
    return { added: !alreadyExists, phone: norm, callers: [...updated] };
}

export async function removeVerifiedCaller(phone) {
    const norm = normalizePhone(phone);
    if (!norm) throw new Error("Invalid phone number format");
    const latest = await getSystemConfig("whitelist", null);
    const current = latest && Array.isArray(latest.callers)
        ? sanitizeCallerList(latest.callers)
        : [...cachedVerifiedCallers];

    if (!current.includes(norm)) {
        return { removed: false, phone: norm, callers: [...current] };
    }
    if (current.length <= 1) {
        throw new Error("Cannot remove the last remaining verified caller");
    }
    const updated = current.filter(c => c !== norm);
    cachedVerifiedCallers = updated;
    await setSystemConfig("whitelist", { callers: updated });
    return { removed: true, phone: norm, callers: [...updated] };
}

export function isWhatsNewEnabled() {
    return cachedAppSettings.whatsNewEnabled !== false;
}

export function getAppSettings() {
    return { ...cachedAppSettings };
}

export async function setWhatsNewEnabled(enabled) {
    const flag = Boolean(enabled);
    cachedAppSettings = { ...cachedAppSettings, whatsNewEnabled: flag };
    await setSystemConfig("app_settings", { whatsNewEnabled: flag });
    return getAppSettings();
}

export async function getAdminAuthConfig() {
    const doc = await getSystemConfig("admin_auth", cachedAdminAuth);
    const pins = doc && doc.pins && typeof doc.pins === "object" ? { ...doc.pins } : {};
    cachedAdminAuth = { pins };
    return cachedAdminAuth;
}

export async function setUserPinHash(phone, pinRecord) {
    const norm = normalizePhone(phone);
    if (!norm) throw new Error("Invalid phone number");
    const current = await getAdminAuthConfig();
    const updatedPins = { ...(current.pins || {}), [norm]: pinRecord };
    cachedAdminAuth = { pins: updatedPins };
    await setSystemConfig("admin_auth", { pins: updatedPins });
    return cachedAdminAuth;
}

async function loadSystemConfigs() {
    await loadVerifiedCallers();
    const appDoc = await getSystemConfig("app_settings", null);
    if (appDoc && typeof appDoc.whatsNewEnabled === "boolean") {
        cachedAppSettings = { whatsNewEnabled: appDoc.whatsNewEnabled };
    }
    await getAdminAuthConfig();
}

// Initialize database
export async function initDB() {
    loadLocalDB();
    if (!CONFIG.MONGODB_URI) {
        console.log("ℹ️ No MONGODB_URI provided. Using local JSON store.");
        await loadSystemConfigs();
        return;
    }

    try {
        console.log("🔌 Connecting to MongoDB Atlas...");
        mongoClient = new MongoClient(CONFIG.MONGODB_URI, {
            serverSelectionTimeoutMS: 5000,
            connectTimeoutMS: 5000
        });
        await mongoClient.connect();
        dbInstance = mongoClient.db("VoiceOS");
        usersCollection = dbInstance.collection("users");
        systemConfigCollection = dbInstance.collection("system_config");
        await usersCollection.createIndex({ phone: 1 }, { unique: true });
        gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
        isMongoConnected = true;
        console.log("✅ MongoDB Atlas connected successfully!");
    } catch (err) {
        console.warn("⚠️ MongoDB Atlas connection failed (" + err.message + "). Fallback to local JSON storage active.");
        isMongoConnected = false;
    }
    await loadSystemConfigs();
}

function ensureUserSettingsDefaults(doc) {
    if (!doc.settings) doc.settings = {};
    if (!doc.settings.language) doc.settings.language = "en";
    const legacyDeadModels = ["gemini-2.0-flash", "gemini-2.5-pro"];
    if (!doc.settings.model || doc.settings.model.includes("1.5") || legacyDeadModels.includes(doc.settings.model)) {
        doc.settings.model = "gemini-2.5-flash";
    }
    if (!doc.settings.english_voice) {
        doc.settings.english_voice = "en-US-JennyNeural";
    }
    if (!doc.settings.hebrew_voice) {
        doc.settings.hebrew_voice = "he-IL-HilaNeural";
    }
    // Song search source: SoundCloud by default, YouTube when the caller switches to it (Music menu, key 5)
    if (!String(doc.settings.search_engine || "").startsWith("ytsearch")) {
        doc.settings.search_engine = "scsearch6:";
    } else {
        doc.settings.search_engine = "ytsearch1:";
    }
    if (!Array.isArray(doc.custom_podcasts)) doc.custom_podcasts = [];
    if (!Array.isArray(doc.youtube_channels)) doc.youtube_channels = [];
    if (!doc.podcast_progress || typeof doc.podcast_progress !== "object") doc.podcast_progress = {};
    if (!Array.isArray(doc.voice_notes)) doc.voice_notes = [];
    if (!doc.playlists || typeof doc.playlists !== "object") doc.playlists = {};
    for (const defName of ["Favorites", "Workout", "Chill", "Driving"]) {
        if (!Array.isArray(doc.playlists[defName])) doc.playlists[defName] = [];
    }
    if (!doc.settings.podcast_speed) doc.settings.podcast_speed = 1.0;
    if (doc.settings.web_search !== "off") doc.settings.web_search = "on";
    if (typeof doc.settings.hide_albums_menu !== "boolean") doc.settings.hide_albums_menu = false;
    if (typeof doc.settings.muse_briefings_enabled !== "boolean") doc.settings.muse_briefings_enabled = true;
}

// Get user profile
export async function getUser(phone) {
    if (!phone) return getDefaultUserData("anonymous");

    if (isMongoConnected && usersCollection) {
        try {
            let doc = await usersCollection.findOne({ phone });
            if (!doc) {
                doc = getDefaultUserData(phone);
                await usersCollection.insertOne(doc);
            }
            ensureUserSettingsDefaults(doc);
            localCache.users[phone] = doc;
            return doc;
        } catch (e) {
            console.error("Mongo getUser error:", e.message);
        }
    }

    // Fallback to local cache
    if (!localCache.users[phone]) {
        localCache.users[phone] = getDefaultUserData(phone);
        saveLocalDB();
    }
    const localUser = localCache.users[phone];
    ensureUserSettingsDefaults(localUser);
    return localUser;
}

// Update user helper
async function updateUser(phone, updateModifier) {
    const user = await getUser(phone);
    updateModifier(user);
    user.updated_at = new Date();
    localCache.users[phone] = user;
    saveLocalDB();

    if (isMongoConnected && usersCollection) {
        try {
            const { _id, ...updateData } = user;
            await usersCollection.updateOne(
                { phone },
                { $set: updateData },
                { upsert: true }
            );
        } catch (e) {
            console.error("Mongo updateUser error:", e.message);
        }
    }
    return user;
}

// Music history
export async function saveMusicHistory(phone, songQuery) {
    return updateUser(phone, (u) => {
        if (!u.music_history) u.music_history = [];
        u.music_history = u.music_history.filter(s => s !== songQuery);
        u.music_history.unshift(songQuery);
        if (u.music_history.length > 20) u.music_history.pop();
    });
}

// Liked songs
export async function saveLikedSong(phone, songQuery) {
    return updateUser(phone, (u) => {
        if (!u.likes) u.likes = [];
        if (!u.likes.includes(songQuery)) {
            u.likes.unshift(songQuery);
        }
    });
}

export async function removeLikedSong(phone, songQuery) {
    return updateUser(phone, (u) => {
        if (u.likes) {
            u.likes = u.likes.filter(s => s !== songQuery);
        }
    });
}

export async function getLikedSongs(phone) {
    const user = await getUser(phone);
    return user.likes || [];
}

// Playlists
export async function createPlaylist(phone, playlistName) {
    return updateUser(phone, (u) => {
        if (!u.playlists) u.playlists = {};
        if (!u.playlists[playlistName]) {
            u.playlists[playlistName] = [];
        }
    });
}

export async function addToPlaylist(phone, playlistName, songQuery) {
    return updateUser(phone, (u) => {
        if (!u.playlists) u.playlists = {};
        if (!u.playlists[playlistName]) u.playlists[playlistName] = [];
        if (!u.playlists[playlistName].includes(songQuery)) {
            u.playlists[playlistName].push(songQuery);
        }
    });
}

export async function getPlaylists(phone) {
    const user = await getUser(phone);
    return user.playlists || {};
}

export async function removeSongFromPlaylist(phone, playlistName, songQuery) {
    return updateUser(phone, (u) => {
        if (u.playlists && Array.isArray(u.playlists[playlistName])) {
            u.playlists[playlistName] = u.playlists[playlistName].filter(s => s !== songQuery);
        }
    });
}

// Chat history
export async function saveChatHistory(phone, role, text) {
    return updateUser(phone, (u) => {
        if (!u.chat_history) u.chat_history = [];
        u.chat_history.push({
            role: role === "user" ? "user" : "model",
            parts: [{ text }]
        });
        u.last_chat_at = Date.now();
        if (u.chat_history.length > 16) {
            u.chat_history = u.chat_history.slice(-16);
        }
    });
}

export async function clearChatHistory(phone) {
    return updateUser(phone, (u) => {
        u.chat_history = [];
    });
}

// Saved Chats / Bookmarked Sessions
export async function saveCurrentChatAsBookmark(phone, title) {
    return updateUser(phone, (u) => {
        if (!u.saved_chats) u.saved_chats = [];
        if (u.chat_history && u.chat_history.length > 0) {
            u.saved_chats.unshift({
                id: Date.now().toString(),
                title: title || (u.chat_history[0]?.parts[0]?.text || "Chat Session").substring(0, 35),
                saved_at: new Date().toISOString(),
                turns: [...u.chat_history]
            });
            if (u.saved_chats.length > 20) u.saved_chats.pop();
        }
    });
}

export async function deleteSavedChat(phone, index) {
    return updateUser(phone, (u) => {
        if (u.saved_chats && u.saved_chats[index]) {
            u.saved_chats.splice(index, 1);
        }
    });
}

export async function deleteSavedChatByIdOrIndex(phone, idOrIndex) {
    let deleted = false;
    const user = await updateUser(phone, (u) => {
        if (!Array.isArray(u.saved_chats)) return;
        let idx = -1;
        if (idOrIndex !== undefined && idOrIndex !== null && String(idOrIndex).trim() !== "") {
            const idStr = String(idOrIndex).trim();
            idx = u.saved_chats.findIndex(c => String(c.id) === idStr);
            if (idx === -1 && /^\d+$/.test(idStr)) {
                const parsed = parseInt(idStr, 10);
                if (parsed >= 0 && parsed < u.saved_chats.length) idx = parsed;
            }
        }
        if (idx >= 0 && idx < u.saved_chats.length) {
            u.saved_chats.splice(idx, 1);
            deleted = true;
        }
    });
    return { deleted, saved_chats: user.saved_chats || [] };
}

// User Settings
export async function updateUserSettings(phone, partialSettings) {
    return updateUser(phone, (u) => {
        if (!u.settings) u.settings = {};
        u.settings = { ...u.settings, ...partialSettings };
    });
}

// Podcast Playback Resume Progress
export function getProgressSeconds(entry) {
    if (typeof entry === "number") return entry;
    return entry && typeof entry.offset === "number" ? entry.offset : 0;
}

export async function savePodcastProgress(phone, episodeKey, offsetSeconds, meta = {}) {
    if (!phone || !episodeKey) return null;
    const cleanOffset = Math.max(0, Math.round(Number(offsetSeconds) || 0));
    if (cleanOffset < 10) return null;

    return updateUser(phone, (u) => {
        if (!u.podcast_progress || typeof u.podcast_progress !== "object") u.podcast_progress = {};
        u.podcast_progress[episodeKey] = {
            offset: cleanOffset,
            title: meta.title || u.podcast_progress[episodeKey]?.title || "",
            podcastTitle: meta.podcastTitle || u.podcast_progress[episodeKey]?.podcastTitle || "",
            audioUrl: meta.audioUrl || u.podcast_progress[episodeKey]?.audioUrl || "",
            podcastId: meta.podcastId || u.podcast_progress[episodeKey]?.podcastId || null,
            feedUrl: meta.feedUrl || u.podcast_progress[episodeKey]?.feedUrl || "",
            updatedAt: Date.now()
        };
        // Keep up to 40 recent episode bookmarks
        const keys = Object.keys(u.podcast_progress);
        if (keys.length > 40) {
            keys.sort((a, b) => (u.podcast_progress[a]?.updatedAt || 0) - (u.podcast_progress[b]?.updatedAt || 0));
            for (const oldKey of keys.slice(0, keys.length - 40)) {
                delete u.podcast_progress[oldKey];
            }
        }
        u.last_podcast = {
            episodeKey,
            offset: cleanOffset,
            title: meta.title || "",
            podcastTitle: meta.podcastTitle || "",
            audioUrl: meta.audioUrl || "",
            podcastId: meta.podcastId || null,
            feedUrl: meta.feedUrl || "",
            updatedAt: Date.now()
        };
    });
}

export async function clearPodcastProgress(phone, episodeKey) {
    if (!phone || !episodeKey) return null;
    return updateUser(phone, (u) => {
        if (u.podcast_progress && u.podcast_progress[episodeKey]) {
            delete u.podcast_progress[episodeKey];
        }
        if (u.last_podcast && u.last_podcast.episodeKey === episodeKey) {
            u.last_podcast = null;
        }
    });
}

// "Continue where I left off": last song position (podcasts use last_podcast, chat uses last_chat_at)
export async function saveLastSong(phone, song = {}) {
    if (!phone || !song.title) return null;
    return updateUser(phone, (u) => {
        u.last_song = {
            title: String(song.title).slice(0, 200),
            fileUrl: song.fileUrl || "",
            offset: Math.max(0, Math.round(Number(song.offset) || 0)),
            playlist: song.playlist && Array.isArray(song.playlist.tracks) && song.playlist.tracks.length <= 50
                ? { name: song.playlist.name || "", tracks: song.playlist.tracks, currentIndex: song.playlist.currentIndex || 0 }
                : null,
            updatedAt: Date.now()
        };
    });
}

export async function clearLastSong(phone, title = null) {
    if (!phone) return null;
    return updateUser(phone, (u) => {
        if (!u.last_song) return;
        if (title && u.last_song.title !== title) return;
        u.last_song = null;
    });
}

// Custom RSS Podcasts
export async function getCustomPodcasts(phone) {
    const user = await getUser(phone);
    return user.custom_podcasts || [];
}

export async function addCustomPodcast(phone, { title, artist = "", feedUrl }) {
    if (!phone || !feedUrl) return null;
    return updateUser(phone, (u) => {
        if (!Array.isArray(u.custom_podcasts)) u.custom_podcasts = [];
        const exists = u.custom_podcasts.some(p => p.feedUrl === feedUrl);
        if (!exists) {
            u.custom_podcasts.unshift({
                title: (title || "Custom Podcast").trim(),
                artist: (artist || "").trim(),
                feedUrl: feedUrl.trim(),
                addedAt: Date.now()
            });
            if (u.custom_podcasts.length > 25) u.custom_podcasts.pop();
        }
    });
}

export async function removeCustomPodcast(phone, index) {
    return updateUser(phone, (u) => {
        if (Array.isArray(u.custom_podcasts) && index >= 0 && index < u.custom_podcasts.length) {
            u.custom_podcasts.splice(index, 1);
        }
    });
}

// Voice Notes
export async function getVoiceNotes(phone) {
    const user = await getUser(phone);
    return user.voice_notes || [];
}

export async function addVoiceNote(phone, text) {
    const clean = (text || "").trim();
    if (!phone || !clean) return null;
    return updateUser(phone, (u) => {
        if (!Array.isArray(u.voice_notes)) u.voice_notes = [];
        u.voice_notes.unshift({
            text: clean,
            createdAt: Date.now()
        });
        if (u.voice_notes.length > 30) u.voice_notes.pop();
    });
}

export async function deleteVoiceNote(phone, index) {
    return updateUser(phone, (u) => {
        if (Array.isArray(u.voice_notes) && index >= 0 && index < u.voice_notes.length) {
            u.voice_notes.splice(index, 1);
        }
    });
}

function resolveNoteIndex(notes, index, expectedCreatedAt = null) {
    if (!Array.isArray(notes)) return -1;
    if (expectedCreatedAt !== null && expectedCreatedAt !== undefined && expectedCreatedAt !== "") {
        const ts = Number(expectedCreatedAt);
        if (!Number.isNaN(ts)) {
            const byTime = notes.findIndex(n => n.createdAt === ts);
            if (byTime !== -1) return byTime;
        }
    }
    const idx = Number(index);
    return Number.isInteger(idx) && idx >= 0 && idx < notes.length ? idx : -1;
}

export async function editVoiceNote(phone, index, newText, expectedCreatedAt = null) {
    const clean = (newText || "").trim();
    if (!phone || !clean) return { updated: false, voice_notes: [] };
    let updated = false;
    const user = await updateUser(phone, (u) => {
        if (!Array.isArray(u.voice_notes)) return;
        const idx = resolveNoteIndex(u.voice_notes, index, expectedCreatedAt);
        if (idx !== -1) {
            u.voice_notes[idx] = {
                ...u.voice_notes[idx],
                text: clean,
                updatedAt: Date.now()
            };
            updated = true;
        }
    });
    return { updated, voice_notes: user.voice_notes || [] };
}

export async function deleteVoiceNoteMatching(phone, index, expectedCreatedAt = null) {
    let deleted = false;
    const user = await updateUser(phone, (u) => {
        if (!Array.isArray(u.voice_notes)) return;
        const idx = resolveNoteIndex(u.voice_notes, index, expectedCreatedAt);
        if (idx !== -1) {
            u.voice_notes.splice(idx, 1);
            deleted = true;
        }
    });
    return { deleted, voice_notes: user.voice_notes || [] };
}

export async function savePodcastClip(phone, episodeTitle, offsetSeconds, transcriptSnippet = "") {
    const mins = Math.floor(Math.max(0, offsetSeconds) / 60);
    const secs = Math.floor(Math.max(0, offsetSeconds) % 60).toString().padStart(2, "0");
    const stamp = `${mins}:${secs}`;
    const snippetPart = transcriptSnippet ? `: "${transcriptSnippet.slice(0, 220)}"` : "";
    return addVoiceNote(phone, `Podcast Clip (${episodeTitle || "Episode"} at ${stamp})${snippetPart}`);
}

// YouTube Audio Channels
export async function getYouTubeChannels(phone) {
    const user = await getUser(phone);
    return user.youtube_channels || [];
}

export async function addYouTubeChannel(phone, { channelId, title }) {
    if (!phone || !channelId) return null;
    return updateUser(phone, (u) => {
        if (!Array.isArray(u.youtube_channels)) u.youtube_channels = [];
        if (!u.youtube_channels.some(c => c.channelId === channelId)) {
            u.youtube_channels.unshift({
                channelId: channelId.trim(),
                title: (title || "YouTube Channel").trim(),
                addedAt: Date.now()
            });
            if (u.youtube_channels.length > 25) u.youtube_channels.pop();
        }
    });
}

export async function removeYouTubeChannel(phone, index) {
    return updateUser(phone, (u) => {
        if (Array.isArray(u.youtube_channels) && index >= 0 && index < u.youtube_channels.length) {
            u.youtube_channels.splice(index, 1);
        }
    });
}


// -----------------------------------------------------------------------------
// MongoDB Atlas GridFS Audio Storage & High-Speed Disk Caching
// -----------------------------------------------------------------------------
let cachedGridFsFilenames = { ts: 0, list: [] };

export function invalidateGridFSCache() {
    cachedGridFsFilenames = { ts: 0, list: [] };
}

export async function saveTrackToGridFS(filename, fileBuffer) {
    if (!isMongoConnected || !dbInstance) throw new Error("MongoDB not connected");
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });

    // Delete existing duplicate if present
    const existing = await gridFSBucket.find({ filename }).toArray();
    for (const doc of existing) {
        try {
            await gridFSBucket.delete(doc._id);
        } catch (e) {}
    }

    const id = await new Promise((resolve, reject) => {
        const uploadStream = gridFSBucket.openUploadStream(filename);
        uploadStream.end(fileBuffer, (err) => {
            if (err) reject(err);
            else resolve(uploadStream.id);
        });
    });
    invalidateGridFSCache();
    return id;
}

export async function listGridFSTracks() {
    if (isMongoConnected && dbInstance) {
        if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
        const docs = await gridFSBucket.find({}).sort({ uploadDate: -1 }).toArray();
        return docs.map(d => ({
            id: d._id.toString(),
            filename: d.filename,
            length: d.length || 0,
            uploadDate: d.uploadDate ? new Date(d.uploadDate).toISOString() : null,
            title: d.metadata?.title || null,
            songCache: Boolean(d.metadata?.songCache),
            source: "gridfs"
        }));
    }

    // Local fallback listing when MongoDB is disconnected
    if (!fs.existsSync(CONFIG.DOWNLOAD_DIR)) return [];
    const entries = fs.readdirSync(CONFIG.DOWNLOAD_DIR, { withFileTypes: true });
    return entries
        .filter(e => e.isFile() && e.name.endsWith(".mp3")
            && !e.name.startsWith("prompt_")
            && !e.name.startsWith("tts_")
            && !e.name.startsWith("podcast_")
            && !e.name.startsWith("upload_"))
        .map(e => {
            const stat = fs.statSync(path.resolve(CONFIG.DOWNLOAD_DIR, e.name));
            return {
                id: e.name,
                filename: e.name,
                length: stat.size,
                uploadDate: stat.mtime.toISOString(),
                source: "local"
            };
        })
        .sort((a, b) => new Date(b.uploadDate) - new Date(a.uploadDate));
}

export async function deleteTrackFromGridFS(idOrFilename) {
    const raw = String(idOrFilename || "").trim();
    if (!raw) throw new Error("Missing track id or filename");

    const deletedFilenames = new Set();
    let deletedCount = 0;

    if (isMongoConnected && dbInstance) {
        if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
        const isObjId = /^[a-f\d]{24}$/i.test(raw) && ObjectId.isValid(raw);
        const query = isObjId ? { _id: new ObjectId(raw) } : { filename: path.basename(raw) };
        const docs = await gridFSBucket.find(query).toArray();
        for (const doc of docs) {
            await gridFSBucket.delete(doc._id);
            deletedCount++;
            if (doc.filename) deletedFilenames.add(doc.filename);
        }
    }

    const candidateName = !/^[a-f\d]{24}$/i.test(raw) ? path.basename(raw) : null;
    if (candidateName && candidateName.endsWith(".mp3")) {
        deletedFilenames.add(candidateName);
    }

    for (const fn of deletedFilenames) {
        const safeName = path.basename(fn);
        if (!safeName || safeName.startsWith("prompt_") || safeName.startsWith("tts_") || safeName.startsWith("podcast_")) {
            continue;
        }
        const diskPath = path.resolve(CONFIG.DOWNLOAD_DIR, safeName);
        if (fs.existsSync(diskPath)) {
            try {
                fs.unlinkSync(diskPath);
                if (!isMongoConnected) deletedCount++;
            } catch (_) {}
        }
    }

    invalidateGridFSCache();
    return { deletedCount, deletedFilenames: Array.from(deletedFilenames) };
}

export async function getTrackPreviewSource(filename) {
    const safeName = path.basename(String(filename || ""));
    if (!safeName || safeName !== filename) return null;

    const diskPath = path.resolve(CONFIG.DOWNLOAD_DIR, safeName);
    if (fs.existsSync(diskPath) && fs.statSync(diskPath).size > 0) {
        return { type: "file", path: diskPath, size: fs.statSync(diskPath).size, filename: safeName };
    }

    const publicPath = path.resolve("public/tracks", safeName);
    if (fs.existsSync(publicPath) && fs.statSync(publicPath).size > 0) {
        return { type: "file", path: publicPath, size: fs.statSync(publicPath).size, filename: safeName };
    }

    if (isMongoConnected && dbInstance) {
        if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
        const docs = await gridFSBucket.find({ filename: safeName }).limit(1).toArray();
        if (docs.length > 0 && docs[0].length > 0) {
            return { type: "gridfs", filename: safeName, size: docs[0].length };
        }
    }

    return null;
}

export function openTrackPreviewStream(source, start, endInclusive) {
    if (source.type === "file") {
        return fs.createReadStream(source.path, { start, end: endInclusive });
    }
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
    // GridFSBucket openDownloadStreamByName uses exclusive `end`
    return gridFSBucket.openDownloadStreamByName(source.filename, { start, end: endInclusive + 1 });
}

export async function isTrackInGridFS(filename) {
    if (!isMongoConnected || !dbInstance) return false;
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
    const docs = await gridFSBucket.find({ filename }).limit(1).toArray();
    return docs.length > 0;
}

export async function ensureTrackCachedOnDisk(filename) {
    // Only plain file names are allowed (blocks ../ path traversal)
    const diskPath = resolveSafeFilePath(CONFIG.DOWNLOAD_DIR, filename);
    const publicPath = resolveSafeFilePath("public/tracks", filename);
    if (!diskPath || !publicPath) return null;

    // 1. Check local /tmp or CONFIG.DOWNLOAD_DIR
    if (fs.existsSync(diskPath) && fs.statSync(diskPath).size > 50000) {
        return diskPath;
    }

    // 2. Check public/tracks if running locally
    if (fs.existsSync(publicPath) && fs.statSync(publicPath).size > 50000) {
        return publicPath;
    }

    // 3. Pull directly from MongoDB Atlas GridFS
    if (!isMongoConnected || !dbInstance) return null;
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });

    const docs = await gridFSBucket.find({ filename }).limit(1).toArray();
    if (docs.length === 0) return null;

    console.log(`[DB] 📥 Streaming "${filename}" from MongoDB Atlas into local disk cache...`);
    await new Promise((resolve, reject) => {
        const downloadStream = gridFSBucket.openDownloadStreamByName(filename);
        const writeStream = fs.createWriteStream(diskPath);
        downloadStream.pipe(writeStream)
            .on("finish", resolve)
            .on("error", reject);
    });

    console.log(`[DB] ⚡ Track cached to disk: ${diskPath} (${fs.statSync(diskPath).size} bytes)`);
    return diskPath;
}

/**
 * Matches a spoken music query against our pre-uploaded MongoDB GridFS tracks
 * (so songs like "Imagine Dragons Believer" or "I'm Good Blue" resolve in <200ms without yt-dlp!).
 */
export async function findMatchingTrackInGridFS(query) {
    if (!query || !isMongoConnected || !dbInstance) return null;
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });

    try {
        if (Date.now() - cachedGridFsFilenames.ts > 10 * 60 * 1000 || cachedGridFsFilenames.list.length === 0) {
            const docs = await gridFSBucket.find({}).project({ filename: 1 }).toArray();
            cachedGridFsFilenames = {
                ts: Date.now(),
                list: docs.map(d => d.filename).filter(Boolean)
            };
        }
        const tokens = query.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(t => t.length >= 2);
        if (tokens.length === 0) return null;
        return cachedGridFsFilenames.list.find(fn => {
            const norm = fn.toLowerCase().replace(/_/g, " ").replace(".mp3", "");
            return tokens.every(tok => norm.includes(tok));
        }) || null;
    } catch (_) {
        return null;
    }
}