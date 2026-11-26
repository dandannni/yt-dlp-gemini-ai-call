import fs from "fs";
import path from "path";
import { MongoClient, GridFSBucket } from "mongodb";
import { CONFIG } from "./config.js";

const LOCAL_DB_FILE = "bot_database.json";
let mongoClient = null;
let dbInstance = null;
let usersCollection = null;
let gridFSBucket = null;
let isMongoConnected = false;

// Default template for a new user
export function getDefaultUserData(phone) {
    return {
        phone,
        music_history: [],
        chat_history: [],
        saved_chats: [],
        likes: [],
        playlists: {
            "Favorites": []
        },
        settings: {
            language: "en", // Default to English ('en' | 'he')
            model: "gemini-2.5-flash",
            hebrew_voice: "he-IL-HilaNeural",
            english_voice: "en-US-JennyNeural", // Jenny (female voice) default
            search_engine: "scsearch6:", // Default to SoundCloud search (reliable on cloud servers)
            tts_speed: "+0%",
            system_prompt_preset: "default"
        },
        updated_at: new Date()
    };
}

// In-Memory cache with local JSON fallback
let localCache = { users: {} };

function loadLocalDB() {
    try {
        if (fs.existsSync(LOCAL_DB_FILE)) {
            const data = JSON.parse(fs.readFileSync(LOCAL_DB_FILE, "utf-8"));
            if (data && data.users) {
                localCache = data;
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

// Initialize database
export async function initDB() {
    loadLocalDB();
    if (!CONFIG.MONGODB_URI) {
        console.log("ℹ️ No MONGODB_URI provided. Using local JSON store.");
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
        await usersCollection.createIndex({ phone: 1 }, { unique: true });
        gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
        isMongoConnected = true;
        console.log("✅ MongoDB Atlas connected successfully!");
    } catch (err) {
        console.warn("⚠️ MongoDB Atlas connection failed (" + err.message + "). Fallback to local JSON storage active.");
        isMongoConnected = false;
    }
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
            if (!doc.settings) doc.settings = {};
            if (!doc.settings.language) doc.settings.language = "en";
            if (!doc.settings.model || doc.settings.model.includes("1.5")) {
                doc.settings.model = "gemini-2.5-flash";
            }
            if (!doc.settings.english_voice || doc.settings.english_voice.includes("Christopher")) {
                doc.settings.english_voice = "en-US-JennyNeural";
            }
            if (!doc.settings.search_engine || doc.settings.search_engine.startsWith("ytsearch")) {
                doc.settings.search_engine = "scsearch6:";
            }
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
    if (!localUser.settings) localUser.settings = {};
    if (!localUser.settings.language) localUser.settings.language = "en";
    if (!localUser.settings.model || localUser.settings.model.includes("1.5")) {
        localUser.settings.model = "gemini-2.5-flash";
    }
    if (!localUser.settings.english_voice || localUser.settings.english_voice.includes("Christopher")) {
        localUser.settings.english_voice = "en-US-JennyNeural";
    }
    if (!localUser.settings.search_engine || localUser.settings.search_engine.startsWith("ytsearch")) {
        localUser.settings.search_engine = "scsearch6:";
    }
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

// Chat history
export async function saveChatHistory(phone, role, text) {
    return updateUser(phone, (u) => {
        if (!u.chat_history) u.chat_history = [];
        u.chat_history.push({
            role: role === "user" ? "user" : "model",
            parts: [{ text }]
        });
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

// User Settings
export async function updateUserSettings(phone, partialSettings) {
    return updateUser(phone, (u) => {
        if (!u.settings) u.settings = {};
        u.settings = { ...u.settings, ...partialSettings };
    });
}


// -----------------------------------------------------------------------------
// MongoDB Atlas GridFS Audio Storage & High-Speed Disk Caching
// -----------------------------------------------------------------------------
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

    return new Promise((resolve, reject) => {
        const uploadStream = gridFSBucket.openUploadStream(filename);
        uploadStream.end(fileBuffer, (err) => {
            if (err) reject(err);
            else resolve(uploadStream.id);
        });
    });
}

export async function isTrackInGridFS(filename) {
    if (!isMongoConnected || !dbInstance) return false;
    if (!gridFSBucket) gridFSBucket = new GridFSBucket(dbInstance, { bucketName: "tracks" });
    const docs = await gridFSBucket.find({ filename }).limit(1).toArray();
    return docs.length > 0;
}

export async function ensureTrackCachedOnDisk(filename) {
    // 1. Check local /tmp or CONFIG.DOWNLOAD_DIR
    const diskPath = path.resolve(CONFIG.DOWNLOAD_DIR, filename);
    if (fs.existsSync(diskPath) && fs.statSync(diskPath).size > 50000) {
        return diskPath;
    }

    // 2. Check public/tracks if running locally
    const publicPath = path.resolve("public/tracks", filename);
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

let cachedGridFsFilenames = { ts: 0, list: [] };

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