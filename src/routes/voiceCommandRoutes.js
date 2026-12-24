import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    playInterruptible,
    playSegmentsInterruptible,
    gatherPlayOrSay,
    gatherSegmentsOrSay,
    generateTTS,
    getUserTtsOptions,
    VOICES
} from "../services/tts.js";
import {
    downloadTwilioRecording,
    analyzeAudioIntent,
    chatWithGemini,
    summarizeNewsBriefing,
    getTransitDirectionsSteps
} from "../services/gemini.js";
import { searchAndDownloadMusic, normalizeMusicQuery } from "../services/music.js";
import { getNewsByChannel, getMultiChannelHeadlinesText, NEWS_CHANNELS } from "../services/news.js";
import { getNewsSession } from "./newsRoutes.js";
import {
    PODCAST_CATALOG,
    getPodcastEpisodes,
    getPodcastEpisodesByFeedUrl,
    searchITunesPodcasts,
    searchYouTubeChannels,
    getYouTubeChannelVideos
} from "../services/podcasts.js";
import { getPodcastSession, startPodcastEpisodePlayback } from "./podcastRoutes.js";
import { FEATURED_ALBUMS, openAlbumById } from "./albumRoutes.js";
import { getChatSession } from "./geminiChat.js";
import { saveActivePodcastProgress } from "../services/player.js";
import {
    getUser,
    saveMusicHistory,
    updateUserSettings,
    getVoiceNotes,
    addVoiceNote,
    deleteVoiceNote,
    getProgressSeconds
} from "../db.js";
import { recordFailure } from "../services/logger.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const voiceCmdQueue = new Map(); // callSid -> { status, resolved, startTime }
const notesSessions = new Map(); // callSid -> { index }
const transitSessions = new Map(); // callSid -> { query, steps, index }

const PODCAST_ALIASES = [
    { id: 1, patterns: [/osim\s*historia/i, /historia/i, /history/i, /עושים היסטוריה/i] },
    { id: 2, patterns: [/bizman/i, /sheavadtem/i, /worked/i, /בזמן שעבדתם/i] },
    { id: 3, patterns: [/ehad/i, /echad/i, /bayom/i, /one day/i, /אחד ביום/i] },
    { id: 4, patterns: [/technologia/i, /technology/i, /עושים טכנולוגיה/i] },
    { id: 5, patterns: [/tshuva/i, /teshuva/i, /hateshuva/i, /doron/i, /התשובה/i] },
    { id: 6, patterns: [/waveform/i, /mkbhd/i, /marques/i, /מרקז/i, /וייבפורם/i] },
    { id: 7, patterns: [/tonight\s*show/i, /fallon/i, /falcon/i, /פאלון/i, /הטונייט/i] },
    { id: 8, patterns: [/cleo/i, /abrams?/i, /huge\s*if\s*true/i, /קליאו/i] }
];

function matchBuiltInOrCustomPodcast(query, customList = []) {
    const q = (query || "").trim();
    if (!q) return null;
    for (const entry of PODCAST_ALIASES) {
        if (entry.patterns.some(rx => rx.test(q))) {
            const cat = PODCAST_CATALOG.find(p => p.id === entry.id);
            if (cat) return { type: "builtin", podcast: cat };
        }
    }
    const lower = q.toLowerCase();
    for (const c of customList) {
        if (c.title.toLowerCase().includes(lower) || lower.includes(c.title.toLowerCase())) {
            return { type: "custom", podcast: c };
        }
    }
    return null;
}

function matchFeaturedAlbum(query) {
    const q = (query || "").toLowerCase();
    if (!q) return null;
    const checks = [
        { id: 1, rx: /dua\s*lipa|דואה ליפה/ },
        { id: 2, rx: /taylor\s*swift|טיילור סוויפט/ },
        { id: 3, rx: /valhalla|viking|ואלהאלה/ },
        { id: 4, rx: /alan\s*walker|אלן ווקר/ },
        { id: 5, rx: /spotify|top\s*hits|chart|ספוטיפיי/ },
        { id: 6, rx: /imagine\s*dragons|אימג'?ין/ },
        { id: 7, rx: /ariana\s*grande|אריאנה/ },
        { id: 8, rx: /edm|dance|pop\s*anthem|דאנס/ }
    ];
    for (const c of checks) {
        if (c.rx.test(q)) return FEATURED_ALBUMS.find(a => a.id === c.id) || null;
    }
    return FEATURED_ALBUMS.find(a => q.includes(a.artist.toLowerCase()) || q.includes(a.title.toLowerCase())) || null;
}

function detectNewsChannelId(query, action) {
    const text = `${query || ""} ${action || ""}`.toLowerCase();
    if (/summary|60|brief|סיכום/.test(text)) return 5;
    if (/tech|geektime|טכנולוגיה|גיקטיים/.test(text)) return 2;
    if (/sport|ספורט/.test(text)) return 3;
    if (/world|bbc|reuters|global|עולם/.test(text)) return 4;
    return 1;
}

function cleanNoteText(raw) {
    return (raw || "")
        .replace(/^(please\s+)?(save|add|take|write|create)\s+(a\s+)?(voice\s+)?(note|reminder)(\s+(that|to|saying))?\s*[:\-]?\s*/i, "")
        .replace(/^(רשום|תרשום|תזכור|שמור|הוסף)(\s+לי)?(\s+פתק|\s+תזכורת)?\s*[:\-]?\s*/i, "")
        .trim();
}

const RESUME_PHRASE = /where (i|we) (left|stopped)|left off|pick up where|continue where|carry on where|מאיפה ש(הפסקתי|עצרתי)|איפה ש(הפסקתי|עצרתי)|להמשיך מאיפה/i;

async function prepareVoiceCommandAsync(callSid, caller, recordingUrl, user) {
    voiceCmdQueue.set(callSid, { status: "pending", startTime: Date.now() });
    const isEn = user.settings?.language !== "he";
    const lang = isEn ? "en" : "he";
    const ttsOpts = getUserTtsOptions(user);

    try {
        // Save active podcast position if caller pressed # while listening
        await saveActivePodcastProgress(callSid, caller);

        const rec = await downloadTwilioRecording(recordingUrl);
        if (!rec) {
            voiceCmdQueue.set(callSid, { status: "no_speech", startTime: Date.now() });
            return;
        }

        const parsed = await analyzeAudioIntent(rec.base64, user.settings?.model, rec.mimeType);
        if (!parsed || !parsed.query) {
            voiceCmdQueue.set(callSid, { status: "no_speech", startTime: Date.now() });
            return;
        }

        const query = parsed.query.trim();
        // "Continue where I left off" -> same as pressing 9 in the main menu (song, podcast or chat)
        const intent = RESUME_PHRASE.test(query) ? "resume" : (parsed.intent || "chat").toLowerCase();
        const action = (parsed.action || "").trim().toLowerCase();
        const payload = { intent, query, action };

        console.log(`[VoiceCmd] ⚡ [Call: ${callSid}] Intent=${intent} Action="${action}" Query="${query}"`);

        if (intent === "news") {
            const chId = detectNewsChannelId(query, action);
            payload.channelId = chId;
            if (chId === 5) {
                const headlines = await getMultiChannelHeadlinesText(lang);
                payload.spokenText = await summarizeNewsBriefing(headlines, lang, user.settings?.model);
            } else {
                payload.items = await getNewsByChannel(chId, lang);
            }
        } else if (intent === "briefing") {
            const headlines = await getMultiChannelHeadlinesText(lang);
            const parts = [];
            if (user.last_podcast?.title && user.last_podcast.offset >= 10) {
                parts.push(`Paused podcast: ${user.last_podcast.title} at ${Math.floor(user.last_podcast.offset / 60)} minutes.`);
            }
            if (user.voice_notes?.length > 0) {
                parts.push(`Latest voice note: ${user.voice_notes[0].text}.`);
            }
            payload.spokenText = await summarizeNewsBriefing(headlines, lang, user.settings?.model, parts.join(" "));
        } else if (intent === "podcast") {
            const wantsResume = action === "resume" || /resume|continue|last|המשך|אחרון/i.test(query);
            if (wantsResume && user.last_podcast?.audioUrl) {
                payload.mode = "resume";
            } else {
                const matched = matchBuiltInOrCustomPodcast(query, user.custom_podcasts || []);
                if (matched?.type === "builtin") {
                    payload.mode = "open";
                    payload.podcastId = matched.podcast.id;
                    payload.podcastTitle = matched.podcast.titleEn;
                    payload.feedUrl = matched.podcast.feedUrl;
                    payload.episodes = await getPodcastEpisodes(matched.podcast.id);
                } else if (matched?.type === "custom") {
                    payload.mode = "open";
                    payload.podcastTitle = matched.podcast.title;
                    payload.feedUrl = matched.podcast.feedUrl;
                    payload.episodes = await getPodcastEpisodesByFeedUrl(matched.podcast.feedUrl, matched.podcast.title);
                } else {
                    const found = await searchITunesPodcasts(query, 3);
                    if (found.length > 0) {
                        payload.mode = "itunes";
                        payload.itunesMatch = found[0];
                        payload.episodes = await getPodcastEpisodesByFeedUrl(found[0].feedUrl, found[0].title);
                    } else {
                        payload.mode = "none";
                    }
                }
            }
        } else if (intent === "youtube") {
            const ytList = user.youtube_channels || [];
            const lowerQ = query.toLowerCase();
            const subMatch = ytList.find(c => c.title.toLowerCase().includes(lowerQ) || lowerQ.includes(c.title.toLowerCase()));
            if (subMatch) {
                payload.ytChannel = subMatch;
                payload.ytVideos = await getYouTubeChannelVideos(subMatch.channelId, subMatch.title);
            } else {
                const foundYt = await searchYouTubeChannels(query, 2);
                if (foundYt.length > 0) {
                    payload.ytChannel = foundYt[0];
                    payload.ytVideos = await getYouTubeChannelVideos(foundYt[0].channelId, foundYt[0].title);
                }
            }
        } else if (intent === "transit") {
            payload.transitSteps = await getTransitDirectionsSteps(query, lang, user.settings?.model);
        } else if (intent === "album") {
            payload.album = matchFeaturedAlbum(query);
        } else if (intent === "chat") {
            const reply = await chatWithGemini(caller, query);
            const replyOpts = isHebrewText(reply)
                ? { ...ttsOpts, voice: ttsOpts.hebrew_voice, isDynamic: true }
                : { ...ttsOpts, voice: ttsOpts.english_voice, isDynamic: true };
            payload.replyText = reply;
            payload.replyFile = await generateTTS(reply, replyOpts);
        }

        voiceCmdQueue.set(callSid, { status: "done", payload, startTime: Date.now() });
    } catch (err) {
        console.error(`[VoiceCmd] ❌ Error resolving shortcut:`, err.message);
        recordFailure("VOICE_CMD", err.message, { callSid, path: "/voice-command/process" });
        voiceCmdQueue.set(callSid, { status: "error", startTime: Date.now() });
    }
}

/**
 * Entry: /voice-command
 */
router.all("/", async (req, res) => {
    const r = new VoiceResponse();
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    await saveActivePodcastProgress(req.body.CallSid, req.body.From);

    const prompt = isEn
        ? "Speak your command after the beep, then press pound."
        : "אמור את הבקשה שלך לאחר הצפצוף, ולחץ סולמית.";

    await playInterruptible(r, prompt, `${CONFIG.BASE_URL}/voice-command/record`, ttsOpts);
    r.record({
        action: `${CONFIG.BASE_URL}/voice-command/process`,
        method: "POST",
        maxLength: 25,
        playBeep: true,
        timeout: 15,
        finishOnKey: "#"
    });
    res.type("text/xml").send(r.toString());
});

router.all("/record", (req, res) => {
    const r = new VoiceResponse();
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }
    r.record({
        action: `${CONFIG.BASE_URL}/voice-command/process`,
        method: "POST",
        maxLength: 25,
        playBeep: true,
        timeout: 15,
        finishOnKey: "#"
    });
    res.type("text/xml").send(r.toString());
});

router.all("/process", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);

    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    prepareVoiceCommandAsync(callSid, caller, req.body.RecordingUrl, user);
    r.redirect(`${CONFIG.BASE_URL}/voice-command/wait-loop`);
    res.type("text/xml").send(r.toString());
});

router.all("/wait-loop", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const job = voiceCmdQueue.get(callSid);

    if (!job) {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    for (let i = 0; i < 20; i++) {
        if (job.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (job.status === "no_speech") {
        voiceCmdQueue.delete(callSid);
        const msg = isEn ? "Could not understand your command. Returning to main menu." : "לא הצלחתי להבין את הפקודה. חוזר לתפריט הראשי.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/twiml`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    if (job.status === "error" || (job.status === "pending" && Date.now() - job.startTime > 30000)) {
        voiceCmdQueue.delete(callSid);
        const msg = isEn ? "Sorry, that command took too long. Returning to main menu." : "מצטער, הפקודה לקחה יותר מדי זמן. חוזר לתפריט הראשי.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/twiml`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    if (job.status !== "done") {
        r.pause({ length: 1 });
        r.redirect(`${CONFIG.BASE_URL}/voice-command/wait-loop`);
        return res.type("text/xml").send(r.toString());
    }

    voiceCmdQueue.delete(callSid);
    const { intent, query, action, channelId, spokenText, items, mode, podcastId, podcastTitle, feedUrl, episodes, itunesMatch, ytChannel, ytVideos, transitSteps, album, replyText, replyFile } = job.payload;

    // 0. Continue where I left off
    if (intent === "resume") {
        r.redirect(`${CONFIG.BASE_URL}/resume`);
        return res.type("text/xml").send(r.toString());
    }

    // 0a. Transit & Directions Step-by-Step Guide
    if (intent === "transit") {
        transitSessions.set(callSid, {
            query,
            steps: Array.isArray(transitSteps) && transitSteps.length ? transitSteps : ["No directions found."],
            index: 0
        });
        r.redirect(`${CONFIG.BASE_URL}/voice-command/transit-read`);
        return res.type("text/xml").send(r.toString());
    }

    // 0b. YouTube Audio Channel Direct Jump
    if (intent === "youtube") {
        if (ytChannel && ytVideos?.length > 0) {
            const podSession = getPodcastSession(callSid);
            podSession.podcastId = null;
            podSession.podcastTitle = ytChannel.title;
            podSession.feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${ytChannel.channelId}`;
            podSession.episodes = ytVideos;
            podSession.epIndex = 0;
            const msg = isEn ? `Opening YouTube channel ${ytChannel.title}.` : `פותח ערוץ יוטיוב ${ytChannel.title}.`;
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/podcasts/browse`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/podcasts/browse`);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/youtube/menu`);
        return res.type("text/xml").send(r.toString());
    }

    // 1. News & Daily Briefing
    if (intent === "news") {
        if (channelId === 5 && spokenText) {
            await playInterruptible(r, spokenText, `${CONFIG.BASE_URL}/twiml`, {
                ...ttsOpts,
                isDynamic: true,
                voice: isHebrewText(spokenText) ? ttsOpts.hebrew_voice : ttsOpts.english_voice
            });
            r.redirect(`${CONFIG.BASE_URL}/news/menu`);
            return res.type("text/xml").send(r.toString());
        }
        if (items && items.length > 0) {
            const ns = getNewsSession(callSid);
            ns.channelId = channelId || 1;
            ns.items = items;
            ns.index = 0;
            const ch = NEWS_CHANNELS[ns.channelId] || NEWS_CHANNELS[1];
            const intro = isEn ? `Opening ${ch.nameEn}.` : `פותח ${ch.nameHe}.`;
            await playInterruptible(r, intro, `${CONFIG.BASE_URL}/news/read`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/news/read`);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/news/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (intent === "briefing") {
        const msg = spokenText || (isEn ? "No briefing updates available." : "אין עדכונים כרגע.");
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/twiml`, {
            ...ttsOpts,
            isDynamic: true,
            voice: isHebrewText(msg) ? ttsOpts.hebrew_voice : ttsOpts.english_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    // 2. Podcast Direct Launch / Resume
    if (intent === "podcast") {
        const podSession = getPodcastSession(callSid);
        if (mode === "resume" && user.last_podcast?.audioUrl) {
            const last = user.last_podcast;
            podSession.podcastId = last.podcastId || null;
            podSession.podcastTitle = last.podcastTitle || "";
            podSession.feedUrl = last.feedUrl || "";
            const msg = isEn ? `Resuming ${last.title || "your podcast"}.` : `ממשיך את ${last.title || "הפודקאסט"}.`;
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            startPodcastEpisodePlayback(callSid, podSession, { guid: last.episodeKey, title: last.title, audioUrl: last.audioUrl }, r, last.offset);
            return res.type("text/xml").send(r.toString());
        }
        if ((mode === "open" || mode === "itunes") && episodes?.length > 0) {
            const showTitle = podcastTitle || itunesMatch?.title || "Podcast";
            podSession.podcastId = podcastId || null;
            podSession.podcastTitle = showTitle;
            podSession.feedUrl = feedUrl || itunesMatch?.feedUrl || "";
            podSession.episodes = episodes;
            podSession.epIndex = 0;
            const ep = episodes[0];
            const savedOff = getProgressSeconds(user.podcast_progress?.[ep.guid]);
            const introSegments = isEn
                ? [
                    { text: `Playing latest episode of ${showTitle}:`, voice: isHebrewText(showTitle) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                    { text: ep.title, voice: isHebrewText(ep.title) || (podcastId && podcastId <= 5) ? ttsOpts.hebrew_voice : ttsOpts.english_voice }
                ]
                : [
                    { text: `מנגן את הפרק האחרון של ${showTitle}:`, voice: isHebrewText(showTitle) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
                    { text: ep.title, voice: isHebrewText(ep.title) || (podcastId && podcastId <= 5) ? ttsOpts.hebrew_voice : ttsOpts.english_voice }
                ];
            await playSegmentsInterruptible(r, introSegments, `${CONFIG.BASE_URL}/podcasts/browse`, ttsOpts);
            startPodcastEpisodePlayback(callSid, podSession, ep, r, savedOff >= 15 ? savedOff : 0);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/podcasts/menu`);
        return res.type("text/xml").send(r.toString());
    }

    // 3. Featured Album Shortcut
    if (intent === "album") {
        if (album) {
            await openAlbumById(callSid, album.id);
            const msg = isEn ? `Opening ${album.title}.` : `פותח ${album.titleHe || album.title}.`;
            await playInterruptible(r, msg, `${CONFIG.BASE_URL}/albums/browse`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/albums/browse`);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/albums/menu`);
        return res.type("text/xml").send(r.toString());
    }

    // 4. Voice Notes (Save / Read)
    if (intent === "notes") {
        const wantsRead = action === "read" || /\b(read|list|show|check)\b.*note|הפתקים|קרא פתקים/i.test(query);
        if (wantsRead) {
            const ns = notesSessions.get(callSid) || { index: 0 };
            ns.index = 0;
            notesSessions.set(callSid, ns);
            r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
            return res.type("text/xml").send(r.toString());
        }
        const cleaned = cleanNoteText(query);
        if (cleaned) {
            await addVoiceNote(caller, cleaned);
            const msg = isEn ? `Note saved: ${cleaned}. Press 1 to review your notes, or Star for main menu.` : `הפתק נשמר: ${cleaned}. לחץ 1 לשמיעת הפתקים, או כוכבית לתפריט.`;
            await gatherSegmentsOrSay(r, [{ text: msg }], `${CONFIG.BASE_URL}/voice-command/notes-action`, 1, 8, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
        return res.type("text/xml").send(r.toString());
    }

    // 5. Settings Quick Actions or Open Settings
    if (intent === "settings") {
        const ql = query.toLowerCase();
        if (/hebrew|עברית/i.test(ql) || action === "he") {
            await updateUserSettings(caller, { language: "he" });
            await playInterruptible(r, "השפה הוגדרה לעברית.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: ttsOpts.hebrew_voice });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/english|אנגלית/i.test(ql) || action === "en") {
            await updateUserSettings(caller, { language: "en" });
            await playInterruptible(r, "Language set to English.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: ttsOpts.english_voice });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/christopher/i.test(ql)) {
            await updateUserSettings(caller, { english_voice: VOICES.ENGLISH.Christopher });
            await playInterruptible(r, "Voice set to Christopher.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: VOICES.ENGLISH.Christopher });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/jenny/i.test(ql)) {
            await updateUserSettings(caller, { english_voice: VOICES.ENGLISH.Jenny });
            await playInterruptible(r, "Voice set to Jenny.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: VOICES.ENGLISH.Jenny });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/\bguy\b|גיא/i.test(ql)) {
            await updateUserSettings(caller, { english_voice: VOICES.ENGLISH.Guy });
            await playInterruptible(r, "Voice set to Guy.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: VOICES.ENGLISH.Guy });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/(search|חיפוש)/i.test(ql) && /(off|disable|stop|כבה|בטל)/i.test(ql)) {
            await updateUserSettings(caller, { web_search: "off" });
            await playInterruptible(r, isEn ? "Google search turned off." : "חיפוש גוגל כובה.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/(search|חיפוש)/i.test(ql) && /(\bon\b|enable|start|הפעל)/i.test(ql)) {
            await updateUserSettings(caller, { web_search: "on" });
            await playInterruptible(r, isEn ? "Google search turned on." : "חיפוש גוגל הופעל.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/avri|אברי/i.test(ql)) {
            await updateUserSettings(caller, { hebrew_voice: VOICES.HEBREW.Avri });
            await playInterruptible(r, "הקול הוגדר לאברי.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: VOICES.HEBREW.Avri });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/hila|הילה/i.test(ql)) {
            await updateUserSettings(caller, { hebrew_voice: VOICES.HEBREW.Hila });
            await playInterruptible(r, "הקול הוגדר להילה.", `${CONFIG.BASE_URL}/twiml`, { ...ttsOpts, voice: VOICES.HEBREW.Hila });
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/(menu\s*7|featured\s*album|אלבומים|תפריט\s*7)/i.test(ql) && /(hide|off|disable|הסתר|כבה|בטל)/i.test(ql)) {
            await updateUserSettings(caller, { hide_albums_menu: true });
            await playInterruptible(r, isEn ? "Menu 7 hidden." : "תפריט 7 הוסתר.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/(menu\s*7|featured\s*album|אלבומים|תפריט\s*7)/i.test(ql) && /(show|on|enable|הצג|הפעל)/i.test(ql)) {
            await updateUserSettings(caller, { hide_albums_menu: false });
            await playInterruptible(r, isEn ? "Menu 7 shown." : "תפריט 7 מוצג כעת.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/youtube|יוטיוב/i.test(ql)) {
            await updateUserSettings(caller, { search_engine: "ytsearch1:" });
            await playInterruptible(r, isEn ? "Music search engine switched to YouTube." : "מנוע חיפוש המוזיקה הוחלף ליוטיוב.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        if (/soundcloud|סאונדקלאוד/i.test(ql)) {
            await updateUserSettings(caller, { search_engine: "scsearch6:" });
            await playInterruptible(r, isEn ? "Music search engine switched to SoundCloud." : "מנוע חיפוש המוזיקה הוחלף לסאונדקלאוד.", `${CONFIG.BASE_URL}/twiml`, ttsOpts);
            r.redirect(`${CONFIG.BASE_URL}/twiml`);
            return res.type("text/xml").send(r.toString());
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    // 6. Music Search / Long Mix
    if (intent === "music" || intent === "music_long") {
        const cleanQuery = normalizeMusicQuery(query);
        await saveMusicHistory(caller, cleanQuery);
        searchAndDownloadMusic(callSid, cleanQuery, { isLong: intent === "music_long", phone: caller });
        await playSegmentsInterruptible(
            r,
            isEn
                ? [{ text: "Searching for", voice: ttsOpts.english_voice }, { text: cleanQuery }]
                : [{ text: "מחפש את", voice: ttsOpts.hebrew_voice }, { text: cleanQuery }],
            `${CONFIG.BASE_URL}/music/wait-loop`,
            ttsOpts
        );
        r.redirect(`${CONFIG.BASE_URL}/music/wait-loop`);
        return res.type("text/xml").send(r.toString());
    }

    // 7. Default -> Conversational AI Reply
    const chatSession = getChatSession(callSid);
    chatSession.pendingReplyText = replyText || "";
    chatSession.pendingTtsFile = replyFile || null;
    const freshUser = await getUser(caller);
    chatSession.activeTurns = freshUser.chat_history || [];
    chatSession.currentTurnIndex = Math.max(0, chatSession.activeTurns.length - 1);
    r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
    res.type("text/xml").send(r.toString());
});

/**
 * Voice Notes Browser: /voice-command/notes-browse & /voice-command/notes-action
 */
router.all("/notes-browse", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const notes = await getVoiceNotes(caller);
    if (!notes || notes.length === 0) {
        const msg = isEn ? "You have no saved voice notes yet." : "אין לך עדיין פתקים קוליים שמורים.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/twiml`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    const ns = notesSessions.get(callSid) || { index: 0 };
    if (ns.index >= notes.length) ns.index = 0;
    notesSessions.set(callSid, ns);

    const note = notes[ns.index];
    const segments = isEn
        ? [
            { text: `Note ${ns.index + 1} of ${notes.length}.`, voice: ttsOpts.english_voice },
            { text: note.text, voice: isHebrewText(note.text) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "Press 6 for next, 4 for previous, 9 to delete, Star for main menu.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `פתק ${ns.index + 1} מתוך ${notes.length}.`, voice: ttsOpts.hebrew_voice },
            { text: note.text, voice: isHebrewText(note.text) ? ttsOpts.hebrew_voice : ttsOpts.english_voice },
            { text: "לחץ 6 להבא, 4 לקודם, 9 למחיקה, כוכבית לתפריט הראשי.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/voice-command/notes-action`, 1, 10, ttsOpts);
    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

router.all("/notes-action", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const key = req.body.Digits;
    const notes = await getVoiceNotes(caller);
    const ns = notesSessions.get(callSid) || { index: 0 };
    notesSessions.set(callSid, ns);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "1") {
        ns.index = 0;
        r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6" && notes.length > 0) {
        ns.index = (ns.index + 1) % notes.length;
        r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "4" && notes.length > 0) {
        ns.index = (ns.index - 1 + notes.length) % notes.length;
        r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "9" && notes.length > 0) {
        await deleteVoiceNote(caller, ns.index);
        ns.index = 0;
        const msg = isEn ? "Note deleted." : "הפתק נמחק.";
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/voice-command/notes-browse`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/voice-command/notes-browse`);
    res.type("text/xml").send(r.toString());
});

/**
 * Transit & Directions Step-by-Step Guide: /voice-command/transit-read & /transit-action
 */
router.all("/transit-read", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const ts = transitSessions.get(callSid);

    if (!ts || !ts.steps?.length) {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }

    const stepText = ts.steps[ts.index];
    const stepVoice = isHebrewText(stepText) ? ttsOpts.hebrew_voice : ttsOpts.english_voice;
    const segments = isEn
        ? [
            { text: `Step ${ts.index + 1} of ${ts.steps.length}.`, voice: ttsOpts.english_voice },
            { text: stepText, voice: stepVoice },
            { text: "Press 6 for next step, 4 to repeat or go back, Star for main menu.", voice: ttsOpts.english_voice }
        ]
        : [
            { text: `צעד ${ts.index + 1} מתוך ${ts.steps.length}.`, voice: ttsOpts.hebrew_voice },
            { text: stepText, voice: stepVoice },
            { text: "לחץ 6 לצעד הבא, 4 לחזרה, כוכבית לתפריט הראשי.", voice: ttsOpts.hebrew_voice }
        ];

    await gatherSegmentsOrSay(r, segments, `${CONFIG.BASE_URL}/voice-command/transit-action`, 1, 12, { ...ttsOpts, isDynamic: true });
    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

router.all("/transit-action", async (req, res) => {
    const r = new VoiceResponse();
    const ts = transitSessions.get(req.body.CallSid);
    const key = req.body.Digits;

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*" || !ts?.steps?.length) {
        r.redirect(`${CONFIG.BASE_URL}/twiml`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "6") {
        if (ts.index < ts.steps.length - 1) ts.index++;
        r.redirect(`${CONFIG.BASE_URL}/voice-command/transit-read`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "4") {
        if (ts.index > 0) ts.index--;
        r.redirect(`${CONFIG.BASE_URL}/voice-command/transit-read`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/voice-command/transit-read`);
    res.type("text/xml").send(r.toString());
});

export default router;
