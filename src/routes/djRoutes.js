import express from "express";
import twilio from "twilio";
import { CONFIG } from "../config.js";
import { gatherPlayOrSay, playMessage, getUserTtsOptions } from "../services/tts.js";
import { getPlayerSession } from "../services/player.js";
import { searchAndDownloadMusic } from "../services/music.js";
import { getMoodSongs } from "../services/gemini.js";
import { getUser } from "../db.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

/**
 * AI DJ by mood (main menu key 6).
 *
 * Cost: one Gemini Flash-Lite call per mood, cached in memory for every caller for
 * DJ_CACHE_MS, so a busy day costs a few calls. If Gemini fails or is slow, the
 * curated hit list for that mood plays instead, so the DJ always works.
 */
const DJ_SET_SIZE = 12;
const DJ_CACHE_MS = 6 * 60 * 60 * 1000;
const DJ_GEMINI_TIMEOUT_MS = 5000;

export const DJ_MOODS = {
    "1": {
        id: "happy", en: "Happy", he: "שמח",
        prompt: "happy, upbeat, feel-good pop and funk hits that make you smile",
        seeds: [
            "Pharrell Williams - Happy", "Justin Timberlake - Can't Stop the Feeling!", "Mark Ronson ft Bruno Mars - Uptown Funk",
            "Katrina and the Waves - Walking on Sunshine", "Harry Styles - As It Was", "Lizzo - Good as Hell",
            "Dua Lipa - Levitating", "Bruno Mars - That's What I Like", "Queen - Don't Stop Me Now",
            "Earth, Wind & Fire - September", "Taylor Swift - Shake It Off", "Doja Cat - Say So"
        ]
    },
    "2": {
        id: "chill", en: "Chill", he: "רגוע",
        prompt: "chill, relaxed, mellow songs for unwinding (acoustic, soft pop, lo-fi friendly vocals)",
        seeds: [
            "Billie Eilish - Birds of a Feather", "Ed Sheeran - Photograph", "Jack Johnson - Better Together",
            "Norah Jones - Don't Know Why", "John Mayer - Gravity", "Coldplay - Yellow",
            "Lana Del Rey - Video Games", "Hozier - Too Sweet", "Frank Ocean - Thinkin Bout You",
            "Khalid - Location", "Bon Iver - Holocene", "The Lumineers - Ho Hey"
        ]
    },
    "3": {
        id: "energetic", en: "Energetic workout", he: "אנרגטי לאימון",
        prompt: "high-energy workout and running anthems with strong beats",
        seeds: [
            "Eminem - Lose Yourself", "Imagine Dragons - Believer", "Survivor - Eye of the Tiger",
            "The Weeknd - Blinding Lights", "Kanye West - Stronger", "Avicii - Levels",
            "AC/DC - Thunderstruck", "Calvin Harris - Summer", "Linkin Park - Numb",
            "David Guetta ft Sia - Titanium", "Queen - We Will Rock You", "Dua Lipa - Physical"
        ]
    },
    "4": {
        id: "romantic", en: "Romantic", he: "רומנטי",
        prompt: "romantic love songs, warm and heartfelt",
        seeds: [
            "Ed Sheeran - Perfect", "John Legend - All of Me", "Bruno Mars - Just the Way You Are",
            "Elvis Presley - Can't Help Falling in Love", "Christina Perri - A Thousand Years", "Etta James - At Last",
            "Whitney Houston - I Will Always Love You", "Shania Twain - You're Still the One", "Beyonce - Halo",
            "Train - Marry Me", "Taylor Swift - Lover", "Lewis Capaldi - Someone You Loved"
        ]
    },
    "5": {
        id: "sad", en: "Sad and emotional", he: "עצוב ומרגש",
        prompt: "sad, emotional, heartfelt ballads",
        seeds: [
            "Adele - Someone Like You", "Lewis Capaldi - Someone You Loved", "Sam Smith - Stay With Me",
            "Billie Eilish - When the Party's Over", "Coldplay - Fix You", "Olivia Rodrigo - Drivers License",
            "Gary Jules - Mad World", "Mike Posner - I Took a Pill in Ibiza", "James Arthur - Impossible",
            "Passenger - Let Her Go", "Johnny Cash - Hurt", "Tom Odell - Another Love"
        ]
    },
    "6": {
        id: "focus", en: "Focus", he: "ריכוז",
        prompt: "calm, steady songs good for focus and concentration, mostly instrumental or soft vocals (film scores, ambient electronic, piano)",
        seeds: [
            "Hans Zimmer - Time", "Ludovico Einaudi - Experience", "Explosions in the Sky - Your Hand in Mine",
            "Max Richter - On the Nature of Daylight", "Tycho - Awake", "Bonobo - Kerala",
            "Ludovico Einaudi - Nuvole Bianche", "Odesza - A Moment Apart", "Yiruma - River Flows in You",
            "M83 - Outro", "Hans Zimmer - Cornfield Chase", "Moby - Porcelain"
        ]
    },
    "7": {
        id: "party", en: "Party and dance", he: "מסיבה וריקודים",
        prompt: "party and dance floor hits, EDM and dance-pop bangers",
        seeds: [
            "David Guetta & Bebe Rexha - I'm Good (Blue)", "The Chainsmokers ft Halsey - Closer", "Avicii - Wake Me Up",
            "LMFAO - Party Rock Anthem", "Daft Punk - Get Lucky", "Calvin Harris & Rihanna - This Is What You Came For",
            "DJ Snake & Lil Jon - Turn Down for What", "Black Eyed Peas - I Gotta Feeling", "Pitbull - Give Me Everything",
            "Swedish House Mafia - Don't You Worry Child", "Rihanna - We Found Love", "Martin Garrix - Animals"
        ]
    },
    "8": {
        id: "israeli", en: "Israeli hits", he: "להיטים ישראליים",
        prompt: "the biggest, most loved Israeli hits in Hebrew (Mizrahi, pop and classic Israeli rock); write artist and song names in Hebrew",
        seeds: [
            "עומר אדם - תל אביב", "נועה קירל - טרלולולו", "עדן חסון - ירח", "אייל גולן - יש בי אהבה",
            "אושר כהן - שקיעות אדומות", "שלמה ארצי - ירח", "אריק איינשטיין - אוהב להיות בבית", "מרגי - שביל החלב",
            "סטטיק ובן אל תבורי - טודו בום", "עידן רייכל - ממעמקים", "שרית חדד - כמו סינדרלה", "עברי לידר - הגלגל"
        ]
    }
};

// Shared mood cache: { songs, at }
const moodCache = new Map();
// Per-call DJ state: { moodKey, played: [] }
const djSessions = new Map();

function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(null), ms))]);
}

/**
 * Returns a fresh set of songs for the mood, skipping anything already played this call.
 */
export async function buildMoodSet(moodKey, played = [], model) {
    const mood = DJ_MOODS[moodKey];
    const playedSet = new Set(played.map(s => s.toLowerCase()));
    const fresh = list => list.filter(s => !playedSet.has(s.toLowerCase()));

    const cached = moodCache.get(mood.id);
    let songs = cached && Date.now() - cached.at < DJ_CACHE_MS ? fresh(cached.songs) : [];

    if (songs.length < 4) {
        const generated = await withTimeout(
            getMoodSongs(mood.prompt, DJ_SET_SIZE, played, model).catch(() => []),
            DJ_GEMINI_TIMEOUT_MS
        );
        if (generated && generated.length >= 4) {
            if (played.length === 0) moodCache.set(mood.id, { songs: generated, at: Date.now() });
            songs = fresh(generated);
        }
    }

    if (songs.length < 4) {
        console.warn(`[DJ] ⚠️ Using curated fallback list for mood "${mood.id}"`);
        songs = fresh(mood.seeds);
        if (songs.length === 0) songs = [...mood.seeds];
    }

    return shuffle(songs);
}

function startDjSet(callSid, moodKey, songs, isEn, phone = null) {
    const mood = DJ_MOODS[moodKey];
    const dj = djSessions.get(callSid) || { moodKey, played: [] };
    dj.moodKey = moodKey;
    dj.played.push(...songs);
    djSessions.delete(callSid);
    djSessions.set(callSid, dj);
    // Keep memory bounded: drop the oldest calls
    while (djSessions.size > 300) djSessions.delete(djSessions.keys().next().value);

    const player = getPlayerSession(callSid);
    player.type = "music";
    player.title = songs[0];
    player.query = songs[0];
    player.offset = 0;
    player.isPaused = false;
    player.volume = 1.0;
    player.returnUrl = `${CONFIG.BASE_URL}/dj/menu`;
    player.playlist = {
        name: `AI DJ: ${isEn ? mood.en : mood.he}`,
        tracks: songs.map(title => ({ title, file: null })),
        currentIndex: 0,
        returnUrl: `${CONFIG.BASE_URL}/dj/menu`,
        refillUrl: `${CONFIG.BASE_URL}/dj/more`
    };

    console.log(`[DJ] 🎧 [Call: ${callSid}] Mood "${mood.id}" set of ${songs.length}: ${songs.slice(0, 3).join(" | ")}...`);
    searchAndDownloadMusic(callSid, songs[0], { keepPlaylist: true, phone });
}

/**
 * AI DJ Menu: /dj/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const prompt = isEn
        ? "AI DJ. What's your mood? Press 1 for happy, 2 for chill, 3 for energetic workout, 4 for romantic, 5 for sad and emotional, 6 for focus, 7 for party and dance, 8 for Israeli hits, 9 to surprise me, or Star for main menu. While playing, press 9 to skip a song."
        : "די ג'יי חכם. מה מצב הרוח? 1 לשמח, 2 לרגוע, 3 לאנרגטי לאימון, 4 לרומנטי, 5 לעצוב ומרגש, 6 לריכוז, 7 למסיבה, 8 ללהיטים ישראליים, 9 להפתעה, או כוכבית לתפריט הראשי. בזמן ההשמעה, 9 מדלג לשיר הבא.";

    await gatherPlayOrSay(r, prompt, `${CONFIG.BASE_URL}/dj/select`, 1, 8, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Mood Selection: /dj/select
 */
router.all("/select", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    let key = req.body.Digits;

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "9") {
        const keys = Object.keys(DJ_MOODS);
        key = keys[Math.floor(Math.random() * keys.length)];
    }
    if (!DJ_MOODS[key]) {
        r.redirect(`${CONFIG.BASE_URL}/dj/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    // New mood = fresh history for this call
    djSessions.set(callSid, { moodKey: key, played: [] });
    const songs = await buildMoodSet(key, [], user.settings?.dj_model);
    startDjSet(callSid, key, songs, isEn, req.body.From);

    const mood = DJ_MOODS[key];
    const intro = isEn
        ? `${mood.en} mood. First up, ${songs[0]}.`
        : `מצב רוח ${mood.he}. מתחילים עם ${songs[0]}.`;
    await playMessage(r, intro, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
    res.type("text/xml").send(r.toString());
});

/**
 * Endless radio: called by the player when the current DJ set runs out: /dj/more
 */
router.all("/more", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const dj = djSessions.get(callSid);

    if (!dj || !DJ_MOODS[dj.moodKey]) {
        r.redirect(`${CONFIG.BASE_URL}/dj/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const songs = await buildMoodSet(dj.moodKey, dj.played, user.settings?.dj_model);
    startDjSet(callSid, dj.moodKey, songs, isEn, req.body.From);
    r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
    res.type("text/xml").send(r.toString());
});

export default router;
