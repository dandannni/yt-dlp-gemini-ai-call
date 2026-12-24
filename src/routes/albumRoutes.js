import express from "express";
import twilio from "twilio";
import { CONFIG } from "../config.js";
import {
    gatherPlayOrSay,
    gatherSegmentsOrSay,
    getUserTtsOptions
} from "../services/tts.js";
import { getPlayerSession } from "../services/player.js";
import { searchAndDownloadMusic } from "../services/music.js";
import { getSpotifyTopHitsTracks } from "../services/topHits.js";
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
            { title: "Dua Lipa - Levitating", file: "dua_lipa_levitating.mp3" },
            { title: "Dua Lipa - Don't Start Now", file: "dua_lipa_dont_start_now.mp3" },
            { title: "Dua Lipa - Physical", file: "dua_lipa_physical.mp3" },
            { title: "Dua Lipa - Break My Heart", file: "dua_lipa_break_my_heart.mp3" },
            { title: "Dua Lipa - Dance The Night", file: "dua_lipa_dance_the_night.mp3" },
            { title: "Dua Lipa - New Rules", file: "dua_lipa_new_rules.mp3" },
            { title: "Dua Lipa - Houdini", file: "dua_lipa_houdini.mp3" },
            { title: "Dua Lipa - One Kiss", file: "dua_lipa_one_kiss.mp3" }
        ]
    },
    {
        id: 2,
        title: "Taylor Swift Top Hits",
        titleHe: "טיילור סוויפט - הלהיטים הגדולים",
        artist: "Taylor Swift",
        tracks: [
            { title: "Taylor Swift - Cruel Summer", file: "taylor_swift_cruel_summer.mp3" },
            { title: "Taylor Swift - Blank Space", file: "taylor_swift_blank_space.mp3" },
            { title: "Taylor Swift - Anti-Hero", file: "taylor_swift_anti_hero.mp3" },
            { title: "Taylor Swift - Shake It Off", file: "taylor_swift_shake_it_off.mp3" },
            { title: "Taylor Swift - Style", file: "taylor_swift_style.mp3" },
            { title: "Taylor Swift - Love Story", file: "taylor_swift_love_story.mp3" },
            { title: "Taylor Swift - Cardigan", file: "taylor_swift_cardigan.mp3" },
            { title: "Taylor Swift - I Can Do It With a Broken Heart", file: "taylor_swift_broken_heart.mp3" }
        ]
    },
    {
        id: 3,
        title: "Valhalla Calling & Viking Anthems",
        titleHe: "ואלהאלה קולינג והמנונים ויקינגיים",
        artist: "Miracle of Sound & Peyton Parrish",
        tracks: [
            { title: "Miracle of Sound - Valhalla Calling", file: "valhalla_calling_miracle.mp3" },
            { title: "Peyton Parrish - Valhalla Calling", file: "valhalla_calling_peyton.mp3" },
            { title: "Miracle of Sound - Valhalla Calling Duet with Peyton Parrish", file: "valhalla_calling_duet.mp3" },
            { title: "Peyton Parrish - Dane", file: "peyton_parrish_dane.mp3" },
            { title: "The Hu - Wolf Totem", file: "the_hu_wolf_totem.mp3" },
            { title: "Gealdyr - Valhalla", file: "gealdyr_valhalla.mp3" }
        ]
    },
    {
        id: 4,
        title: "Alan Walker Famous Songs",
        titleHe: "אלן ווקר - כל השירים המוכרים",
        artist: "Alan Walker",
        tracks: [
            { title: "Alan Walker - Faded", file: "alan_walker_faded.mp3" },
            { title: "Alan Walker - Alone", file: "alan_walker_alone.mp3" },
            { title: "Alan Walker - The Spectre", file: "alan_walker_the_spectre.mp3" },
            { title: "Alan Walker - On My Way", file: "alan_walker_on_my_way.mp3" },
            { title: "Alan Walker - Darkside", file: "alan_walker_darkside.mp3" },
            { title: "Alan Walker - Sing Me to Sleep", file: "alan_walker_sing_me_to_sleep.mp3" },
            { title: "Alan Walker - All Falls Down", file: "alan_walker_all_falls_down.mp3" },
            { title: "Alan Walker - Lily", file: "alan_walker_lily.mp3" }
        ]
    },
    {
        id: 5,
        title: "Spotify Global Top Streamed Hits",
        titleHe: "השירים המושמעים ביותר בעולם בספוטיפיי",
        artist: "Global Chart Toppers",
        tracks: [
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
        ]
    },
    {
        id: 6,
        title: "Imagine Dragons Hits & Albums",
        titleHe: "אימג'ין דראגונס - הלהיטים והאלבומים",
        artist: "Imagine Dragons",
        tracks: [
            { title: "Imagine Dragons - Believer", file: "imagine_dragons_believer.mp3" },
            { title: "Imagine Dragons - Radioactive", file: "imagine_dragons_radioactive.mp3" },
            { title: "Imagine Dragons - Demons", file: "imagine_dragons_demons.mp3" },
            { title: "Imagine Dragons - Bones", file: "imagine_dragons_bones.mp3" },
            { title: "Imagine Dragons - Bad Liar", file: "imagine_dragons_bad_liar.mp3" },
            { title: "Imagine Dragons - Thunder", file: "imagine_dragons_thunder.mp3" },
            { title: "Imagine Dragons - Enemy", file: "imagine_dragons_enemy.mp3" },
            { title: "Imagine Dragons - Natural", file: "imagine_dragons_natural.mp3" }
        ]
    },
    {
        id: 7,
        title: "Ariana Grande Top Hits",
        titleHe: "אריאנה גרנדה - הלהיטים הגדולים",
        artist: "Ariana Grande",
        tracks: [
            { title: "Ariana Grande - 7 Rings", file: "ariana_grande_7_rings.mp3" },
            { title: "Ariana Grande - Thank U, Next", file: "ariana_grande_thank_u_next.mp3" },
            { title: "Ariana Grande - Side to Side", file: "ariana_grande_side_to_side.mp3" },
            { title: "Ariana Grande - Positions", file: "ariana_grande_positions.mp3" },
            { title: "Ariana Grande - Into You", file: "ariana_grande_into_you.mp3" },
            { title: "Ariana Grande - Bang Bang", file: "ariana_grande_bang_bang.mp3" },
            { title: "Ariana Grande - We Can't Be Friends", file: "ariana_grande_we_cant_be_friends.mp3" },
            { title: "Ariana Grande - No Tears Left to Cry", file: "ariana_grande_no_tears_left_to_cry.mp3" }
        ]
    },
    {
        id: 8,
        title: "Global EDM & Pop Anthems",
        titleHe: "להיטי דאנס ופופ בינלאומיים",
        artist: "World Top DJs & Pop Icons",
        tracks: [
            { title: "David Guetta & Bebe Rexha - I'm Good (Blue)", file: "david_guetta_im_good_blue.mp3" },
            { title: "The Chainsmokers ft Daya - Don't Let Me Down", file: "chainsmokers_dont_let_me_down.mp3" },
            { title: "The Chainsmokers ft Halsey - Closer", file: "chainsmokers_closer.mp3" },
            { title: "Avicii - Wake Me Up", file: "avicii_wake_me_up.mp3" },
            { title: "Marshmello & Bastille - Happier", file: "marshmello_happier.mp3" },
            { title: "Calvin Harris - Summer", file: "calvin_harris_summer.mp3" },
            { title: "DJ Snake ft Justin Bieber - Let Me Love You", file: "dj_snake_let_me_love_you.mp3" },
            { title: "Clean Bandit ft Jess Glynne - Rather Be", file: "clean_bandit_rather_be.mp3" }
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

export async function resolveAlbumTracks(album) {
    if (!album) return [];
    if (album.id === 5) {
        const live = await getSpotifyTopHitsTracks().catch(() => null);
        if (live?.tracks?.length) return [...live.tracks];
    }
    return [...(album.tracks || [])];
}

export async function openAlbumById(callSid, albumId) {
    const selected = FEATURED_ALBUMS.find(a => a.id === albumId);
    if (!selected) return null;
    const session = getAlbumSession(callSid);
    session.albumId = albumId;
    session.tracks = await resolveAlbumTracks(selected);
    session.trackIndex = 0;
    return selected;
}

function startTrackPlayback(callSid, trackObj, r, playlistContext = null, phone = null) {
    const title = typeof trackObj === "string" ? trackObj : trackObj.title;
    const file = typeof trackObj === "object" ? trackObj.file : null;
    const playerState = getPlayerSession(callSid);

    playerState.type = "music";
    playerState.title = title;
    playerState.query = title;
    playerState.offset = 0;
    playerState.isPaused = false;
    playerState.volume = 1.0;
    playerState.returnUrl = `${CONFIG.BASE_URL}/albums/browse`;
    playerState.playlist = playlistContext || null;

    // Instant pre-downloaded MP3 playback from MongoDB Atlas / Disk Cache
    if (file) {
        console.log(`[Albums] ⚡ [Call: ${callSid}] Instant MP3 playback: "${title}" -> ${file}`);
        playerState.fileUrl = `${CONFIG.BASE_URL}/audio/${file}`;
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return;
    }

    // Dynamic resolution fallback
    console.log(`[Albums] 🔍 [Call: ${callSid}] Dynamic resolution for "${title}"`);
    searchAndDownloadMusic(callSid, title, { keepPlaylist: Boolean(playlistContext), phone });
    r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
}

/**
 * Albums Main Menu: /albums/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    console.log(`[Albums] 💿 [Call: ${req.body.CallSid}] Opening Albums & Playlists Menu`);

    const prompt = isEn
        ? "Featured Albums. Press 1 for Dua Lipa, 2 for Taylor Swift, 3 for Valhalla Calling, 4 for Alan Walker, 5 for Spotify Top Hits, 6 for Imagine Dragons, 7 for Ariana Grande, 8 for EDM and Pop Anthems, Star for main menu."
        : "אלבומים ולהיטים מובילים: 1 לדואה ליפה, 2 לטיילור סוויפט, 3 לואלהאלה קולינג, 4 לאלן ווקר, 5 ללהיטי ספוטיפיי, 6 לאימג'ין דראגונס, 7 לאריאנה גרנדה, 8 ללהיטי דאנס ופופ, כוכבית לתפריט הראשי.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/albums/select`,
        1,
        8,
        ttsOpts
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
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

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
    session.tracks = await resolveAlbumTracks(selected);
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
    const ttsOpts = getUserTtsOptions(user);

    if (!session.tracks || session.tracks.length === 0) {
        r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const trackObj = session.tracks[session.trackIndex];
    const trackTitle = typeof trackObj === "string" ? trackObj : trackObj.title;

    const segments = isEn
        ? [
            { text: trackTitle },
            { text: "Press 5 to play, 6 for next song, 4 for previous song, 1 to play album on shuffle, Star for album menu.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: trackTitle },
            { text: "לחץ 5 להשמעה, 6 לשיר הבא, 4 לשיר הקודם, 1 להשמעה בערבוב, כוכבית לתפריט אלבומים.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(
        r,
        segments,
        `${CONFIG.BASE_URL}/albums/action`,
        1,
        10,
        ttsOpts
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
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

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

        const playlistContext = {
            name: "Album Shuffle",
            tracks: session.tracks,
            currentIndex: 0
        };

        console.log(`[Albums] 🔀 [Call: ${req.body.CallSid}] Starting shuffle playback with: "${currentTrack.title || currentTrack}"`);
        startTrackPlayback(req.body.CallSid, currentTrack, r, playlistContext, req.body.From);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Play selected track with sequential continuous autoplay!
        const currentTrack = session.tracks[session.trackIndex];
        const playlistContext = {
            name: "Album Sequential",
            tracks: session.tracks,
            currentIndex: session.trackIndex
        };

        console.log(`[Albums] ▶️ [Call: ${req.body.CallSid}] Playing track: "${currentTrack.title || currentTrack}" (Index: ${session.trackIndex})`);
        startTrackPlayback(req.body.CallSid, currentTrack, r, playlistContext, req.body.From);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        session.trackIndex = (session.trackIndex + 1) % session.tracks.length;
        r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        session.trackIndex = (session.trackIndex - 1 + session.tracks.length) % session.tracks.length;
        r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
    res.type("text/xml").send(r.toString());
});

export default router;
