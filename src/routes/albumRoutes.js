import express from "express";
import twilio from "twilio";
import { CONFIG } from "../config.js";
import { gatherPlayOrSay, playInterruptible } from "../services/tts.js";
import { getPlayerSession } from "../services/player.js";
import { searchAndDownloadMusic } from "../services/music.js";
import { getUser } from "../db.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

export const FEATURED_ALBUMS = [
    {
        id: 1,
        title: "Dua Lipa Hits & Albums",
        titleHe: "דואה ליפה - להיטים ואלבומים",
        artist: "Dua Lipa",
        tracks: [
            "Dua Lipa - Levitating",
            "Dua Lipa - Don't Start Now",
            "Dua Lipa - Physical",
            "Dua Lipa - Break My Heart",
            "Dua Lipa - Dance The Night",
            "Dua Lipa - New Rules",
            "Dua Lipa - Houdini",
            "Dua Lipa - One Kiss"
        ]
    },
    {
        id: 2,
        title: "Taylor Swift Top Hits",
        titleHe: "טיילור סוויפט - הלהיטים הגדולים",
        artist: "Taylor Swift",
        tracks: [
            "Taylor Swift - Cruel Summer",
            "Taylor Swift - Blank Space",
            "Taylor Swift - Anti-Hero",
            "Taylor Swift - Shake It Off",
            "Taylor Swift - Style",
            "Taylor Swift - Love Story",
            "Taylor Swift - Cardigan",
            "Taylor Swift - I Can Do It With a Broken Heart"
        ]
    },
    {
        id: 3,
        title: "Valhalla Calling & Viking Anthems",
        titleHe: "ואלהאלה קולינג והמנונים ויקינגיים",
        artist: "Miracle of Sound & Peyton Parrish",
        tracks: [
            "Miracle of Sound - Valhalla Calling",
            "Peyton Parrish - Valhalla Calling",
            "Miracle of Sound - Valhalla Calling Duet with Peyton Parrish",
            "Peyton Parrish - Dane",
            "The Hu - Wolf Totem",
            "Gealdyr - Valhalla"
        ]
    },
    {
        id: 4,
        title: "Alan Walker Famous Songs",
        titleHe: "אלן ווקר - כל השירים המוכרים",
        artist: "Alan Walker",
        tracks: [
            "Alan Walker - Faded",
            "Alan Walker - Alone",
            "Alan Walker - The Spectre",
            "Alan Walker - On My Way",
            "Alan Walker - Darkside",
            "Alan Walker - Sing Me to Sleep",
            "Alan Walker - All Falls Down",
            "Alan Walker - Lily"
        ]
    },
    {
        id: 5,
        title: "Spotify Global Top Streamed Hits",
        titleHe: "השירים המושמעים ביותר בעולם בספוטיפיי",
        artist: "Global Chart Toppers",
        tracks: [
            "Billie Eilish - Birds of a Feather",
            "Sabrina Carpenter - Espresso",
            "The Weeknd - Blinding Lights",
            "Post Malone ft Morgan Wallen - I Had Some Help",
            "Teddy Swims - Lose Control",
            "Benson Boone - Beautiful Things",
            "Hozier - Too Sweet",
            "Dua Lipa - Illusion",
            "Coldplay - Viva La Vida",
            "Harry Styles - As It Was"
        ]
    }
];

const albumSessions = new Map();

function getAlbumSession(callSid) {
    if (!albumSessions.has(callSid)) {
        albumSessions.set(callSid, {
            albumId: 1,
            tracks: [],
            trackIndex: 0
        });
    }
    return albumSessions.get(callSid);
}

/**
 * Albums Main Menu: /albums/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    console.log(`[Albums] 💿 [Call: ${req.body.CallSid}] Opening Albums & Playlists Menu`);

    const prompt = isEn
        ? "Featured Albums. Press 1 for Dua Lipa, 2 for Taylor Swift, 3 for Valhalla Calling, 4 for Alan Walker, 5 for Spotify Global Top Hits, Star for main menu."
        : "אלבומים ולהיטים מובילים: 1 לדואה ליפה, 2 לטיילור סוויפט, 3 לואלהאלה קולינג, 4 לאלן ווקר, 5 ללהיטי ספוטיפיי העולמיים, כוכבית לתפריט הראשי.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/albums/select`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Album Selection: /albums/select
 */
router.all("/select", async (req, res) => {
    const r = new VoiceResponse();
    const session = getAlbumSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    const albumId = parseInt(key);
    const selected = FEATURED_ALBUMS.find(a => a.id === albumId);

    if (!selected) {
        r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
        return res.type("text/xml").send(r.toString());
    }

    session.albumId = albumId;
    session.tracks = [...selected.tracks];
    session.trackIndex = 0;

    console.log(`[Albums] 🎵 [Call: ${req.body.CallSid}] Selected "${selected.title}" (${session.tracks.length} tracks)`);
    r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
    res.type("text/xml").send(r.toString());
});

/**
 * Album Track Browser: /albums/browse
 */
router.all("/browse", async (req, res) => {
    const r = new VoiceResponse();
    const session = getAlbumSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    if (!session.tracks || session.tracks.length === 0) {
        r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const currentTrack = session.tracks[session.trackIndex];
    const albumObj = FEATURED_ALBUMS.find(a => a.id === session.albumId);
    const albumName = isEn ? albumObj?.title : albumObj?.titleHe;

    const prompt = isEn
        ? `${currentTrack}. Press 5 to play, 6 for next song, 4 for previous song, 1 to play album on shuffle, Star for album menu.`
        : `${currentTrack}. לחץ 5 להשמעה, 6 לשיר הבא, 4 לשיר הקודם, 1 להשמעה בערבוב, כוכבית לתפריט אלבומים.`;

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/albums/action`,
        1,
        10,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Album Track Action: /albums/action
 */
router.all("/action", async (req, res) => {
    const r = new VoiceResponse();
    const session = getAlbumSession(req.body.CallSid);
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        // Shuffle play entire album!
        const shuffled = [...session.tracks].sort(() => Math.random() - 0.5);
        session.tracks = shuffled;
        session.trackIndex = 0;
        const currentTrack = session.tracks[0];

        const playerState = getPlayerSession(req.body.CallSid);
        playerState.type = "music";
        playerState.title = currentTrack;
        playerState.query = currentTrack;
        playerState.returnUrl = `${CONFIG.BASE_URL}/albums/browse`;
        playerState.playlist = {
            name: "Album Shuffle",
            tracks: session.tracks,
            currentIndex: 0
        };

        console.log(`[Albums] 🔀 [Call: ${req.body.CallSid}] Starting shuffle playback with: "${currentTrack}"`);
        searchAndDownloadMusic(req.body.CallSid, currentTrack);

        const playMsg = isEn ? `Playing on shuffle: ${currentTrack}` : `משמיע בערבוב: ${currentTrack}`;
        await playInterruptible(r, playMsg, `${CONFIG.BASE_URL}/music/wait-loop`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Play selected track with sequential autoplay!
        const currentTrack = session.tracks[session.trackIndex];
        const playerState = getPlayerSession(req.body.CallSid);
        playerState.type = "music";
        playerState.title = currentTrack;
        playerState.query = currentTrack;
        playerState.returnUrl = `${CONFIG.BASE_URL}/albums/browse`;
        playerState.playlist = {
            name: "Album Continuous",
            tracks: session.tracks,
            currentIndex: session.trackIndex
        };

        console.log(`[Albums] ▶️ [Call: ${req.body.CallSid}] Playing track: "${currentTrack}" (Sequential index: ${session.trackIndex})`);
        searchAndDownloadMusic(req.body.CallSid, currentTrack);

        const playMsg = isEn ? `Playing ${currentTrack}` : `מנגן את ${currentTrack}`;
        await playInterruptible(r, playMsg, `${CONFIG.BASE_URL}/music/wait-loop`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        if (session.trackIndex < session.tracks.length - 1) session.trackIndex++;
        r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        if (session.trackIndex > 0) session.trackIndex--;
        r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
    res.type("text/xml").send(r.toString());
});

export default router;
