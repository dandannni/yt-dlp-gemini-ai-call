import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import { getUser, getTrackPreviewSource } from "../db.js";
import { playInterruptible, playSegmentsInterruptible, getUserTtsOptions } from "../services/tts.js";
import { getPlayerSession } from "../services/player.js";
import { searchAndDownloadMusic } from "../services/music.js";
import { getPodcastSession, startPodcastEpisodePlayback } from "./podcastRoutes.js";
import { getResumeCandidate, formatResumeTime, setPendingSongOffset } from "../services/resume.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

// Pulls "track_abc.mp3" out of ".../audio/track_abc.mp3?x" or ".../tracks/name.mp3"
function getOwnAudioRef(fileUrl) {
    const m = /\/(audio|tracks|music)\/([^/?#]+)/.exec(fileUrl || "");
    if (!m) return null;
    let name = m[2];
    try { name = decodeURIComponent(name); } catch (_) {}
    return { dir: m[1] === "tracks" ? "tracks" : "audio", name };
}

/**
 * Continue where I left off: /resume
 * Reached by pressing 9 in the main menu or saying "continue where I left off".
 */
router.all("/", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const enVoice = ttsOpts.english_voice;
    const heVoice = ttsOpts.hebrew_voice;
    const uiVoice = isEn ? enVoice : heVoice;
    const titleVoice = (t) => (isHebrewText(t) ? heVoice : enVoice);

    const candidate = getResumeCandidate(user);
    if (!candidate) {
        const msg = isEn ? "Nothing to continue right now." : "אין כרגע משהו להמשיך.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/main-menu-router`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    console.log(`[Resume] ⏯️ [Call: ${callSid}] Continuing ${candidate.type} "${candidate.title}" at ${Math.round(candidate.offset)}s`);

    if (candidate.type === "chat") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu-action?resume=1`);
        return res.type("text/xml").send(r.toString());
    }

    const timeLabel = formatResumeTime(candidate.offset, isEn);
    const intro = [
        { text: isEn ? "Continuing" : "ממשיך את", voice: uiVoice },
        { text: candidate.title || (isEn ? "where you left off" : "מאיפה שעצרת"), voice: titleVoice(candidate.title) },
        { text: isEn ? `from ${timeLabel}.` : `מ-${timeLabel}.`, voice: uiVoice }
    ];

    if (candidate.type === "podcast") {
        const last = candidate.data;
        const podSession = getPodcastSession(callSid);
        podSession.podcastId = last.podcastId || null;
        podSession.podcastTitle = last.podcastTitle || "";
        podSession.feedUrl = last.feedUrl || "";
        podSession.episodes = [];
        podSession.epIndex = 0;
        // Pressing a key during the intro just starts playback (the intro redirects into the player)
        await playSegmentsInterruptible(r, intro, `${CONFIG.BASE_URL}/player-play`, ttsOpts);
        startPodcastEpisodePlayback(callSid, podSession, { guid: last.episodeKey, title: last.title, audioUrl: last.audioUrl }, r, last.offset);
        // Episode list is not loaded, so Star returns to the podcasts menu instead of the browser
        getPlayerSession(callSid).returnUrl = `${CONFIG.BASE_URL}/podcasts/menu`;
        return res.type("text/xml").send(r.toString());
    }

    // Song
    const song = candidate.data;
    const playerState = getPlayerSession(callSid);
    playerState.type = "music";
    playerState.title = song.title;
    playerState.query = song.title;
    playerState.isPaused = false;
    playerState.volume = 1.0;
    playerState.episodeKey = null;
    playerState.playlist = song.playlist && Array.isArray(song.playlist.tracks) ? { ...song.playlist } : null;
    playerState.returnUrl = `${CONFIG.BASE_URL}/music/menu`;

    // Our own stored track (disk, bundled or MongoDB GridFS) plays straight away at the saved offset
    const ref = getOwnAudioRef(song.fileUrl);
    let available = false;
    if (ref) {
        try { available = Boolean(await getTrackPreviewSource(ref.name)); } catch (_) {}
    }
    if (available) {
        playerState.fileUrl = `${CONFIG.BASE_URL}/${ref.dir}/${encodeURIComponent(ref.name)}`;
        playerState.offset = song.offset;
        await playSegmentsInterruptible(r, intro, `${CONFIG.BASE_URL}/player-play`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/player-play`);
        return res.type("text/xml").send(r.toString());
    }

    // Remote stream links expire, so look the song up again (while the intro plays) and seek once it resolves
    setPendingSongOffset(callSid, song.offset);
    searchAndDownloadMusic(callSid, song.title, { keepPlaylist: Boolean(playerState.playlist), phone: caller });
    await playSegmentsInterruptible(r, intro, `${CONFIG.BASE_URL}/music/wait-loop`, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
    res.type("text/xml").send(r.toString());
});

export default router;
