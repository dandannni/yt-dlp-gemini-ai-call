import express from "express";
import twilio from "twilio";
import { CONFIG, isHebrewText } from "../config.js";
import {
    gatherPlayOrSay,
    playInterruptible,
    playSegmentsInterruptible,
    generateTTS,
    getUserTtsOptions,
    VOICES
} from "../services/tts.js";
import { recordFailure } from "../services/logger.js";
import {
    transcribeAudio,
    analyzeAudioIntent,
    chatWithGemini,
    summarizeChatSoFar,
    AVAILABLE_MODELS
} from "../services/gemini.js";
import { liveExitTargets, signMediaStreamToken } from "../services/liveCall.js";
import { addMuseChatTask, isMuseChatEnabled } from "../services/museChat.js";
import {
    getUser,
    saveChatHistory,
    clearChatHistory,
    saveCurrentChatAsBookmark,
    deleteSavedChat,
    updateUserSettings,
    isCallerVerified,
    isWhatsNewEnabled,
    setWhatsNewEnabled
} from "../db.js";

const router = express.Router();
const VoiceResponse = twilio.twiml.VoiceResponse;

const chatSessions = new Map();

export function getChatSession(callSid) {
    if (!chatSessions.has(callSid)) {
        chatSessions.set(callSid, {
            activeTurns: [],
            currentTurnIndex: 0,
            pendingReplyText: "",
            pendingTtsFile: null,
            browseIndex: 0
        });
    }
    return chatSessions.get(callSid);
}

async function promptForMuseMessage(r, user, isEn) {
    const speakPrompt = isEn
        ? "Leave a message for Muse after the tone. Press pound when finished. Muse will reply as a briefing on a later call."
        : "השאר הודעה למיוז לאחר הצפצוף, ולחץ סולמית לסיום. מיוז יענה כעדכון בשיחה הבאה.";
    await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/muse-record-prompt`, {
        voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
    });
    r.record({
        action: `${CONFIG.BASE_URL}/chat/muse-process-speech`,
        method: "POST",
        maxLength: 300,
        playBeep: true,
        timeout: 45,
        finishOnKey: "#"
    });
}

/**
 * Chat Main Menu: /chat/menu
 */
router.all("/menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    console.log(`[Chat] 🤖 [Call: ${req.body.CallSid}] Opening Chat Menu (Lang: ${isEn ? "English" : "Hebrew"})`);

    const prompt = isEn
        ? "AI Assistant. Press 1 for a new chat, 2 to continue recent chat, 3 for saved chats, 4 for settings, 5 for live real-time call, 7 to leave a message for Muse, Star for main menu."
        : "שיחה עם בינה מלאכותית: 1 לשיחה חדשה, 2 להמשך שיחה מהיסטוריה, 3 לשיחות שמורות, 4 להגדרות, 5 לשיחה חיה בזמן אמת, 7 להשארת הודעה למיוז, כוכבית לתפריט הראשי.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/menu-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Chat Menu Action
 */
router.all("/menu-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    // "Continue where I left off" (/resume) jumps straight into "continue recent chat"
    const key = req.query.resume === "1" ? "2" : req.body.Digits;

    console.log(`[Chat] 🔘 [Call: ${req.body.CallSid}] Chat menu key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        // Start brand new chat via voice recording (Zero Twilio ASR cost)
        console.log(`[Chat] 🆕 [Call: ${req.body.CallSid}] Starting brand new chat session`);
        await clearChatHistory(caller);
        session.activeTurns = [];
        session.currentTurnIndex = 0;

        const speakPrompt = isEn ? "Speak after the tone. Press pound when finished." : "דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        // Continue chat from history
        const history = user.chat_history || [];
        if (history.length === 0) {
            console.log(`[Chat] ℹ️ [Call: ${req.body.CallSid}] No previous history found`);
            const noHistMsg = isEn ? "No previous chats found in history." : "אין שיחות קודמות בהיסטוריה.";
            await playInterruptible(r, noHistMsg, `${CONFIG.BASE_URL}/chat/menu`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }

        console.log(`[Chat] 📜 [Call: ${req.body.CallSid}] Resuming chat with ${history.length} previous turns`);
        session.activeTurns = [...history];
        session.currentTurnIndex = Math.max(0, history.length - 1);

        const resumePrompt = isEn ? "Resuming previous chat. Speak after the tone, and press pound when finished." : "ממשיך שיחה קודמת. דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, resumePrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        // Saved chats
        const saved = user.saved_chats || [];
        if (saved.length === 0) {
            console.log(`[Chat] ℹ️ [Call: ${req.body.CallSid}] No saved chats found`);
            const noSavedMsg = isEn ? "No saved chats found." : "אין שיחות שמורות.";
            await playInterruptible(r, noSavedMsg, `${CONFIG.BASE_URL}/chat/menu`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }
        session.browseIndex = 0;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        // Settings
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Real-Time Conversation Mode (Twilio Media Streams <-> Gemini Live WebSocket)
        r.redirect(`${CONFIG.BASE_URL}/chat/live-call`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "7") {
        // Async Muse chat: leave a spoken message; Muse replies later as a briefing.
        if (!isMuseChatEnabled() || !isCallerVerified(caller)) {
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }
        console.log(`[Chat] 📨 [Call: ${req.body.CallSid}] Leaving async message for Muse`);
        await promptForMuseMessage(r, user, isEn);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

async function downloadTwilioAudio(recordingUrl) {
    if (!recordingUrl) return null;
    const baseUri = recordingUrl.replace(/\.(mp3|wav)$/i, "");
    const candidateUrls = [
        `${baseUri}.wav`,
        `${baseUri}.mp3`,
        recordingUrl
    ];

    let headers = {};
    if (CONFIG.TWILIO_ACCOUNT_SID && CONFIG.TWILIO_AUTH_TOKEN) {
        headers["Authorization"] = "Basic " + Buffer.from(`${CONFIG.TWILIO_ACCOUNT_SID}:${CONFIG.TWILIO_AUTH_TOKEN}`).toString("base64");
    }

    for (let attempt = 1; attempt <= 5; attempt++) {
        for (const candidate of candidateUrls) {
            try {
                let res = await fetch(candidate, { headers });
                if (!res.ok && (res.status === 401 || res.status === 403)) {
                    res = await fetch(candidate);
                }
                if (res.ok) {
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (buf.length > 500) {
                        const isWav = candidate.endsWith(".wav");
                        return {
                            data: buf.toString("base64"),
                            mimeType: isWav ? "audio/wav" : "audio/mp3"
                        };
                    }
                }
            } catch (e) {
                // proceed to next candidate
            }
        }
        if (attempt < 5) await new Promise(r => setTimeout(r, 600));
    }
    return null;
}

/**
 * Handle DTMF interrupts during record announcement prompt
 */
router.all("/record-prompt", (req, res) => {
    const r = new VoiceResponse();
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }
    r.record({
        action: `${CONFIG.BASE_URL}/chat/process-speech`,
        method: "POST",
        maxLength: 300,
        playBeep: true,
        timeout: 45,
        finishOnKey: "#"
    });
    res.type("text/xml").send(r.toString());
});

const chatQueue = new Map();

async function runChatTurnAsync(callSid, caller, recordingUrl, initialQueryText, user) {
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const session = getChatSession(callSid);

    chatQueue.set(callSid, { status: "pending", startTime: Date.now() });

    try {
        let queryText = initialQueryText || null;

        if (!queryText && recordingUrl) {
            console.log(`[Chat] 🎙️ [Call: ${callSid}] Speech recording received: ${recordingUrl}`);
            const audioPayload = await downloadTwilioAudio(recordingUrl);
            if (audioPayload) {
                queryText = await transcribeAudio(audioPayload.data, audioPayload.mimeType, user.settings?.model);
                if (!queryText) {
                    const intentData = await analyzeAudioIntent(audioPayload.data, user.settings?.model, audioPayload.mimeType);
                    if (intentData?.query) queryText = intentData.query;
                }
            }
        }

        if (!queryText) {
            console.warn(`[Chat] ⚠️ [Call: ${callSid}] Could not transcribe user speech.`);
            recordFailure("CHAT_ASR", "Could not transcribe Twilio recording", { callSid, path: "/chat/process-speech" });
            chatQueue.set(callSid, { status: "no_speech", startTime: Date.now() });
            return;
        }

        console.log(`[Chat] 🧠 [Call: ${callSid}] Query recognized: "${queryText}"`);
        const replyText = await chatWithGemini(caller, queryText);
        console.log(`[Chat] 💬 [Call: ${callSid}] Gemini replied: "${replyText.slice(0, 100)}..."`);

        const replyOpts = isHebrewText(replyText)
            ? { ...ttsOpts, voice: ttsOpts.hebrew_voice, isDynamic: true }
            : { ...ttsOpts, voice: ttsOpts.english_voice, isDynamic: true };
        const ttsFile = await generateTTS(replyText, replyOpts);

        session.pendingReplyText = replyText;
        session.pendingTtsFile = ttsFile;

        const freshUser = await getUser(caller);
        session.activeTurns = freshUser.chat_history || [];
        session.currentTurnIndex = Math.max(0, session.activeTurns.length - 1);

        chatQueue.set(callSid, { status: "done", startTime: Date.now() });
    } catch (err) {
        console.error(`[Chat] ❌ Async chat error:`, err.message);
        recordFailure("CHAT_GEMINI", err.message, { callSid, path: "/chat/process-speech" });
        chatQueue.set(callSid, { status: "error", startTime: Date.now() });
    }
}

/**
 * Process User Speech -> Background Queue (never breaches Twilio 15s timeout!)
 */
router.all("/process-speech", async (req, res) => {
    const r = new VoiceResponse();
    try {
        const caller = req.body.From;
        const callSid = req.body.CallSid;
        const user = await getUser(caller);
        const recordingUrl = req.body.RecordingUrl;
        const initialQuery = req.body.SpeechResult || req.body.TranscriptionText || null;

        if (req.body.Digits === "*") {
            r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
            return res.type("text/xml").send(r.toString());
        }

        runChatTurnAsync(callSid, caller, recordingUrl, initialQuery, user);
        r.redirect(`${CONFIG.BASE_URL}/chat/wait-loop`);
        return res.type("text/xml").send(r.toString());
    } catch (err) {
        console.error(`[Chat] ❌ /process-speech error:`, err.message);
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }
});

const museChatQueue = new Map();

async function runMuseMessageAsync(callSid, caller, recordingUrl, initialQueryText, user) {
    const isEn = user.settings?.language !== "he";
    museChatQueue.set(callSid, { status: "pending", startTime: Date.now() });

    try {
        let queryText = initialQueryText || null;
        if (!queryText && recordingUrl) {
            const audioPayload = await downloadTwilioAudio(recordingUrl);
            if (audioPayload) {
                // Transcription only: the reply itself comes from Muse, not Gemini.
                queryText = await transcribeAudio(audioPayload.data, audioPayload.mimeType, user.settings?.model);
                if (!queryText) {
                    const intentData = await analyzeAudioIntent(audioPayload.data, user.settings?.model, audioPayload.mimeType);
                    if (intentData?.query) queryText = intentData.query;
                }
            }
        }

        if (!queryText) {
            recordFailure("MUSE_CHAT_ASR", "Could not transcribe Muse message recording", {
                callSid,
                path: "/chat/muse-process-speech"
            });
            museChatQueue.set(callSid, { status: "no_speech", startTime: Date.now() });
            return;
        }

        const task = await addMuseChatTask({
            caller,
            callSid,
            language: isEn ? "en" : "he",
            text: queryText
        });
        console.log(`[Chat] 📨 [Call: ${callSid}] Saved async Muse message ${task.id}`);
        museChatQueue.set(callSid, { status: "done", startTime: Date.now(), taskId: task.id });
    } catch (err) {
        console.error(`[Chat] ❌ Async Muse message error:`, err.message);
        recordFailure("MUSE_CHAT", err.message, { callSid, path: "/chat/muse-process-speech" });
        museChatQueue.set(callSid, { status: "error", startTime: Date.now() });
    }
}

router.all("/muse-record-prompt", (req, res) => {
    const r = new VoiceResponse();
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }
    r.record({
        action: `${CONFIG.BASE_URL}/chat/muse-process-speech`,
        method: "POST",
        maxLength: 300,
        playBeep: true,
        timeout: 45,
        finishOnKey: "#"
    });
    res.type("text/xml").send(r.toString());
});

router.all("/muse-process-speech", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const callSid = req.body.CallSid;

    if (!isMuseChatEnabled() || !isCallerVerified(caller)) {
        r.reject();
        return res.type("text/xml").send(r.toString());
    }
    if (req.body.Digits === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const user = await getUser(caller);
    runMuseMessageAsync(
        callSid,
        caller,
        req.body.RecordingUrl,
        req.body.SpeechResult || req.body.TranscriptionText || null,
        user
    );
    r.redirect(`${CONFIG.BASE_URL}/chat/muse-wait-loop`);
    res.type("text/xml").send(r.toString());
});

router.all("/muse-wait-loop", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const task = museChatQueue.get(callSid);

    if (!task) {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    for (let i = 0; i < 20; i++) {
        if (task.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (task.status === "done") {
        museChatQueue.delete(callSid);
        const donePrompt = isEn
            ? "Got it. I saved your message for Muse. Muse will reply as a briefing on a later call. Press 7 to send another message, Star for the AI menu."
            : "קיבלתי. שמרתי את ההודעה למיוז. מיוז יענה כעדכון בשיחה הבאה. לחץ 7 להודעה נוספת, כוכבית לתפריט הבינה המלאכותית.";
        await gatherPlayOrSay(
            r,
            donePrompt,
            `${CONFIG.BASE_URL}/chat/muse-after-action`,
            1,
            8,
            { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
        );
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "no_speech") {
        museChatQueue.delete(callSid);
        const retryPrompt = isEn
            ? "Could not understand speech. Leave a message for Muse after the tone, and press pound when finished."
            : "לא הצלחתי לזהות דיבור. השאר הודעה למיוז לאחר הצפצוף, ולסיום לחץ סולמית.";
        await playInterruptible(r, retryPrompt, `${CONFIG.BASE_URL}/chat/muse-record-prompt`, ttsOpts);
        r.record({
            action: `${CONFIG.BASE_URL}/chat/muse-process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "error" || (Date.now() - task.startTime > 35000)) {
        museChatQueue.delete(callSid);
        const errMsg = isEn
            ? "I could not save your message for Muse. Please try again."
            : "לא הצלחתי לשמור את ההודעה למיוז. אנא נסה שוב.";
        await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/chat/menu`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    r.pause({ length: 1 });
    r.redirect(`${CONFIG.BASE_URL}/chat/muse-wait-loop`);
    res.type("text/xml").send(r.toString());
});

router.all("/muse-after-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    if (req.body.Digits === "7" && isMuseChatEnabled() && isCallerVerified(caller)) {
        await promptForMuseMessage(r, user, isEn);
        return res.type("text/xml").send(r.toString());
    }
    r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Polling Loop while Gemini thinks & renders TTS: /chat/wait-loop
 */
router.all("/wait-loop", async (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);
    const task = chatQueue.get(callSid);

    if (!task) {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    // Fast-path: wait up to 5s inside this request to avoid unnecessary roundtrips
    for (let i = 0; i < 20; i++) {
        if (task.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (task.status === "done") {
        chatQueue.delete(callSid);
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "no_speech") {
        chatQueue.delete(callSid);
        const retryPrompt = isEn
            ? "Could not understand speech. Speak after the tone, and press pound when finished."
            : "לא הצלחתי לזהות דיבור. אנא דבר לאחר הצפצוף, ולסיום לחץ סולמית.";
        await playInterruptible(r, retryPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, ttsOpts);
        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (task.status === "error" || (Date.now() - task.startTime > 35000)) {
        chatQueue.delete(callSid);
        const errMsg = isEn
            ? "I encountered a temporary issue. Please try asking again."
            : "נתקלתי בבעיה זמנית. אנא נסה שוב.";
        await playInterruptible(r, errMsg, `${CONFIG.BASE_URL}/chat/menu`, ttsOpts);
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    r.pause({ length: 1 });
    r.redirect(`${CONFIG.BASE_URL}/chat/wait-loop`);
    res.type("text/xml").send(r.toString());
});

/**
 * Play Model Reply + Gather Next Action
 */
router.all("/play-reply", async (req, res) => {
    const r = new VoiceResponse();
    const user = await getUser(req.body.From);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);

    const g = r.gather({
        input: "dtmf",
        numDigits: 1,
        finishOnKey: "",
        action: `${CONFIG.BASE_URL}/chat/post-reply-action`,
        method: "POST",
        timeout: 2
    });

    if (!session.pendingTtsFile && session.pendingReplyText) {
        const replyOpts = (isHebrewText(session.pendingReplyText) || !isEn)
            ? { ...getUserTtsOptions(user), voice: user.settings?.hebrew_voice || VOICES.HEBREW.Hila, isDynamic: true }
            : { ...getUserTtsOptions(user), voice: user.settings?.english_voice || VOICES.ENGLISH.Jenny, isDynamic: true };
        session.pendingTtsFile = await generateTTS(session.pendingReplyText, replyOpts);
    }

    if (session.pendingTtsFile) {
        g.play(`${CONFIG.BASE_URL}/audio/${session.pendingTtsFile}`);
    }

    // Controls prompt
    const ctrlPrompt = isEn
        ? "1 to continue, 3 to save, 4 for previous turn, 6 for next turn, 7 for summary, Star for menu."
        : "1 להמשך, 3 לשמירה, 4 לקודם, 6 להבא, 7 לסיכום, כוכבית לתפריט.";

    await gatherPlayOrSay(
        r,
        ctrlPrompt,
        `${CONFIG.BASE_URL}/chat/post-reply-action`,
        1,
        8,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Controls After Reply (1=Continue, 3=Save, 4=Repeat Prev, 6=Repeat Next, 7=Summary, *=Menu)
 */
router.all("/post-reply-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    const key = req.body.Digits;

    console.log(`[Chat] 🔘 [Call: ${req.body.CallSid}] Post-reply action key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1") {
        // Continue chat via voice recording (Zero Twilio ASR cost)
        const speakPrompt = isEn ? "Speak after the tone. Press pound when finished." : "דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
        await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });

        r.record({
            action: `${CONFIG.BASE_URL}/chat/process-speech`,
            method: "POST",
            maxLength: 300,
            playBeep: true,
            timeout: 45,
            finishOnKey: "#"
        });
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        // Save current chat session
        const title = session.activeTurns[0]?.parts[0]?.text?.slice(0, 30) || (isEn ? "Saved Chat" : "שיחה שמורה");
        await saveCurrentChatAsBookmark(caller, title);
        console.log(`[Chat] 💾 [Call: ${req.body.CallSid}] Chat bookmarked: "${title}"`);
        const savedMsg = isEn ? "Chat saved successfully." : "השיחה נשמרה בהצלחה.";
        await playInterruptible(r, savedMsg, `${CONFIG.BASE_URL}/chat/play-reply`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        // Replay previous model response
        const modelTurns = (session.activeTurns || []).filter(t => t.role === "model");
        if (session.currentTurnIndex > 0) session.currentTurnIndex--;
        const turn = modelTurns[session.currentTurnIndex] || modelTurns[modelTurns.length - 1];
        if (turn) {
            session.pendingReplyText = turn.parts[0]?.text || "";
            session.pendingTtsFile = await generateTTS(session.pendingReplyText, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "6") {
        // Replay next model response
        const modelTurns = (session.activeTurns || []).filter(t => t.role === "model");
        if (session.currentTurnIndex < modelTurns.length - 1) session.currentTurnIndex++;
        const turn = modelTurns[session.currentTurnIndex];
        if (turn) {
            session.pendingReplyText = turn.parts[0]?.text || "";
            session.pendingTtsFile = await generateTTS(session.pendingReplyText, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
        }
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "7") {
        // Quick 15-second summary
        console.log(`[Chat] 📝 [Call: ${req.body.CallSid}] Generating quick chat summary`);
        const summary = await summarizeChatSoFar(caller);
        session.pendingReplyText = summary;
        session.pendingTtsFile = await generateTTS(summary, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/play-reply`);
    res.type("text/xml").send(r.toString());
});

/**
 * Browse Saved Chats
 */
router.all("/browse-saved", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);

    const saved = user.saved_chats || [];
    if (saved.length === 0) {
        const noSavedMsg = isEn ? "No saved chats." : "אין שיחות שמורות.";
        await playInterruptible(r, noSavedMsg, `${CONFIG.BASE_URL}/chat/menu`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    const current = saved[session.browseIndex];
    const prompt = isEn
        ? `Saved chat: ${current.title}. Press 5 to continue this chat, 6 for next, 4 for previous, 9 to delete, Star to return.`
        : `שיחה שמורה: ${current.title}. לחץ 5 להמשך שיחה זו, 6 להבאה, 4 לקודמת, 9 למחיקה, כוכבית לחזרה.`;

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/saved-action`,
        1,
        10,
        { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice }
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
    res.type("text/xml").send(r.toString());
});

/**
 * Saved Chat Action
 */
router.all("/saved-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const session = getChatSession(req.body.CallSid);
    const key = req.body.Digits;

    const saved = user.saved_chats || [];

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "5") {
        // Resume saved chat
        const target = saved[session.browseIndex];
        if (target && target.turns) {
            console.log(`[Chat] 📂 [Call: ${req.body.CallSid}] Resuming saved chat: "${target.title}"`);
            await clearChatHistory(caller);
            for (const t of target.turns) {
                await saveChatHistory(caller, t.role, t.parts[0]?.text);
            }
            session.activeTurns = [...target.turns];
            const speakPrompt = isEn ? "Resuming saved conversation. Speak after the tone, and press pound when finished." : "ממשיך שיחה זו. דבר לאחר הצפצוף, ולחץ סולמית לסיום.";
            await playInterruptible(r, speakPrompt, `${CONFIG.BASE_URL}/chat/record-prompt`, {
                voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
            });
            r.record({
                action: `${CONFIG.BASE_URL}/chat/process-speech`,
                method: "POST",
                maxLength: 300,
                playBeep: true,
                timeout: 45,
                finishOnKey: "#"
            });
            return res.type("text/xml").send(r.toString());
        }
    }

    if (key === "6") {
        if (session.browseIndex < saved.length - 1) session.browseIndex++;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "4") {
        if (session.browseIndex > 0) session.browseIndex--;
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "9") {
        // Delete saved chat
        await deleteSavedChat(caller, session.browseIndex);
        session.browseIndex = 0;
        console.log(`[Chat] 🗑️ [Call: ${req.body.CallSid}] Deleted saved chat at index ${session.browseIndex}`);
        const delMsg = isEn ? "Chat deleted." : "השיחה נמחקה.";
        await playInterruptible(r, delMsg, `${CONFIG.BASE_URL}/chat/browse-saved`, {
            voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice
        });
        r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
        return res.type("text/xml").send(r.toString());
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/browse-saved`);
    res.type("text/xml").send(r.toString());
});

/**
 * Settings Menu: /chat/settings
 * Mirrors every per-user setting on the /app website (language, model, persona, both voices,
 * speech speed, podcast speed) plus Google Search on/off and the "What's new" announcement.
 */
export const TTS_SPEED_STEPS = ["-20%", "-10%", "+0%", "+10%", "+20%", "+30%"];
export const PODCAST_SPEED_STEPS = [1, 1.25, 1.5, 2];
const PERSONA_STEPS = ["default", "tutor", "brief"];
const PERSONA_LABELS = {
    default: { en: "default", he: "רגיל" },
    tutor: { en: "tutor", he: "מורה" },
    brief: { en: "brief", he: "תמציתי" }
};

export function nextInCycle(list, current) {
    const idx = list.findIndex(v => String(v) === String(current));
    return list[(idx + 1) % list.length];
}

function voiceLabel(voiceId) {
    for (const group of [VOICES.ENGLISH, VOICES.HEBREW]) {
        for (const [label, id] of Object.entries(group)) {
            if (id === voiceId) return label;
        }
    }
    return String(voiceId || "").replace(/^[a-z]{2}-[A-Z]{2}-/, "").replace(/Neural$/, "");
}

function hebrewVoiceLabel(voiceId) {
    if (voiceId === VOICES.HEBREW.Avri) return "אברי";
    if (voiceId === VOICES.HEBREW.Hila) return "הילה";
    return voiceLabel(voiceId);
}

function spokenSpeed(speed, isEn) {
    const n = parseInt(String(speed || "+0%"), 10) || 0;
    if (n === 0) return isEn ? "normal" : "רגיל";
    if (isEn) return `${n > 0 ? "plus" : "minus"} ${Math.abs(n)} percent`;
    return `${n > 0 ? "פלוס" : "מינוס"} ${Math.abs(n)} אחוז`;
}

function spokenModel(modelId, isEn) {
    const m = AVAILABLE_MODELS.find(x => x.id === modelId);
    if (m) return isEn ? m.name : m.nameHe;
    return modelId;
}

function settingsVoiceOpts(user, isEn) {
    return { voice: isEn ? user.settings?.english_voice : user.settings?.hebrew_voice, rate: user.settings?.tts_speed || "+0%" };
}

router.all("/settings", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    console.log(`[Settings] ⚙️ [Call: ${req.body.CallSid}] Opening Settings Menu`);

    const prompt = isEn
        ? "Settings. 1 English voice, 2 AI model, 3 persona style, 4 speech speed, 5 language, 6 Hebrew voice, 7 podcast speed, 8 Google search on or off, 9 for more system options including Menu 7 and music engine, 0 to hear your current settings, Star to return."
        : "הגדרות. 1 קול בעברית, 2 מודל בינה מלאכותית, 3 סגנון שיחה, 4 קצב דיבור, 5 שפה, 6 קול באנגלית, 7 מהירות פודקאסטים, 8 חיפוש גוגל פועל או כבוי, 9 לאפשרויות נוספות כולל תפריט 7 ומנוע מוזיקה, 0 לשמיעת ההגדרות הנוכחיות, כוכבית לחזרה.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/settings-action`,
        1,
        8,
        settingsVoiceOpts(user, isEn)
    );

    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * Cycles to the next voice in the chosen language (same list the website offers).
 */
async function handleVoiceToggle(caller, user, isEn, targetLang, r) {
    const ttsOpts = getUserTtsOptions(user);
    const back = `${CONFIG.BASE_URL}/chat/settings`;
    if (targetLang === "en") {
        const list = Object.values(VOICES.ENGLISH);
        const next = nextInCycle(list, user.settings?.english_voice || VOICES.ENGLISH.Jenny);
        await updateUserSettings(caller, { english_voice: next });
        const label = voiceLabel(next);
        console.log(`[Settings] English voice changed to ${label}`);
        if (isEn) {
            await playInterruptible(r, `English voice set to ${label}.`, back, { ...ttsOpts, voice: next });
        } else {
            await playSegmentsInterruptible(
                r,
                [{ text: "הקול באנגלית הוגדר ל", voice: ttsOpts.hebrew_voice }, { text: label, voice: next }],
                back,
                ttsOpts
            );
        }
        return;
    }

    const list = Object.values(VOICES.HEBREW);
    const next = nextInCycle(list, user.settings?.hebrew_voice || VOICES.HEBREW.Hila);
    await updateUserSettings(caller, { hebrew_voice: next });
    const labelHe = hebrewVoiceLabel(next);
    console.log(`[Settings] Hebrew voice changed to ${voiceLabel(next)}`);
    if (isEn) {
        await playSegmentsInterruptible(
            r,
            [{ text: "Hebrew voice set to", voice: ttsOpts.english_voice }, { text: labelHe, voice: next }],
            back,
            ttsOpts
        );
    } else {
        await playInterruptible(r, `הקול בעברית הוגדר לקול של ${labelHe}.`, back, { ...ttsOpts, voice: next });
    }
}

/**
 * Settings Action Router
 */
router.all("/settings-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;
    const back = `${CONFIG.BASE_URL}/chat/settings`;
    const say = async (text, extra = {}) => {
        await playInterruptible(r, text, back, { ...settingsVoiceOpts(user, isEn), ...extra });
        r.redirect(back);
        return res.type("text/xml").send(r.toString());
    };

    console.log(`[Settings] 🔘 [Call: ${req.body.CallSid}] Settings key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "1" || key === "6") {
        // 1 = voice for the current language, 6 = voice for the other language
        const primary = isEn ? "en" : "he";
        const target = key === "1" ? primary : (primary === "en" ? "he" : "en");
        await handleVoiceToggle(caller, user, isEn, target, r);
        r.redirect(back);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "2") {
        r.redirect(`${CONFIG.BASE_URL}/chat/models-menu`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "3") {
        const nextPreset = nextInCycle(PERSONA_STEPS, user.settings?.system_prompt_preset || "default");
        await updateUserSettings(caller, { system_prompt_preset: nextPreset });
        console.log(`[Settings] Persona preset changed to ${nextPreset}`);
        const label = PERSONA_LABELS[nextPreset][isEn ? "en" : "he"];
        return say(isEn ? `Persona style set to ${label}.` : `סגנון השיחה הוגדר ל${label}.`);
    }

    if (key === "4") {
        const nextSpeed = nextInCycle(TTS_SPEED_STEPS, user.settings?.tts_speed || "+0%");
        await updateUserSettings(caller, { tts_speed: nextSpeed });
        console.log(`[Settings] Speech rate changed to ${nextSpeed}`);
        return say(isEn ? `Speech speed set to ${spokenSpeed(nextSpeed, true)}.` : `קצב הדיבור הוגדר ל${spokenSpeed(nextSpeed, false)}.`, { rate: nextSpeed });
    }

    if (key === "5") {
        const newLang = isEn ? "he" : "en";
        await updateUserSettings(caller, { language: newLang });
        console.log(`[Settings] 🌐 System language toggled to: ${newLang === "en" ? "English" : "Hebrew"}`);
        if (newLang === "en") {
            await playInterruptible(r, "Language set to English.", back, {
                voice: user.settings?.english_voice || VOICES.ENGLISH.Jenny
            });
        } else {
            await playInterruptible(r, "השפה הוגדרה בהצלחה לעברית.", back, {
                voice: user.settings?.hebrew_voice || VOICES.HEBREW.Hila
            });
        }
        r.redirect(back);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "7") {
        const nextPod = nextInCycle(PODCAST_SPEED_STEPS, Number(user.settings?.podcast_speed || 1));
        await updateUserSettings(caller, { podcast_speed: nextPod });
        console.log(`[Settings] Podcast speed changed to ${nextPod}x`);
        return say(isEn ? `Podcast speed set to ${nextPod} times.` : `מהירות הפודקאסטים הוגדרה ל-${nextPod}.`);
    }

    if (key === "8") {
        const nextSearch = user.settings?.web_search === "off" ? "on" : "off";
        await updateUserSettings(caller, { web_search: nextSearch });
        console.log(`[Settings] Google Search grounding turned ${nextSearch}`);
        return say(nextSearch === "on"
            ? (isEn ? "Google search is on. Answers will use live web results." : "חיפוש גוגל פועל. התשובות ישתמשו בתוצאות עדכניות מהרשת.")
            : (isEn ? "Google search is off. Answers will be faster but may be out of date." : "חיפוש גוגל כבוי. התשובות יהיו מהירות יותר אבל עלולות לא להיות עדכניות."));
    }

    if (key === "9") {
        r.redirect(`${CONFIG.BASE_URL}/chat/settings-more`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "0") {
        const s = user.settings || {};
        const searchOn = s.web_search !== "off";
        const menu7Hidden = Boolean(s.hide_albums_menu);
        const engineLabel = String(s.search_engine || "").startsWith("ytsearch") ? "YouTube" : "SoundCloud";
        const engineLabelHe = String(s.search_engine || "").startsWith("ytsearch") ? "יוטיוב" : "סאונדקלאוד";
        const whatsNewOn = isWhatsNewEnabled() && s.whats_new_enabled !== false;
        const persona = PERSONA_LABELS[s.system_prompt_preset || "default"] || PERSONA_LABELS.default;
        const summary = isEn
            ? `Language English. Model ${spokenModel(s.model || "gemini-2.5-flash", true)}. Persona ${persona.en}. English voice ${voiceLabel(s.english_voice)}. Hebrew voice ${voiceLabel(s.hebrew_voice)}. Speech speed ${spokenSpeed(s.tts_speed, true)}. Podcast speed ${Number(s.podcast_speed || 1)} times. Google search ${searchOn ? "on" : "off"}. What's new announcement ${whatsNewOn ? "on" : "off"}. Menu 7 Featured Albums ${menu7Hidden ? "hidden" : "shown"}. Music search ${engineLabel}.`
            : `שפה עברית. מודל ${spokenModel(s.model || "gemini-2.5-flash", false)}. סגנון ${persona.he}. קול בעברית ${hebrewVoiceLabel(s.hebrew_voice)}. קול באנגלית ${voiceLabel(s.english_voice)}. קצב דיבור ${spokenSpeed(s.tts_speed, false)}. מהירות פודקאסטים ${Number(s.podcast_speed || 1)}. חיפוש גוגל ${searchOn ? "פועל" : "כבוי"}. הודעת מה חדש ${whatsNewOn ? "פועלת" : "כבויה"}. תפריט 7 אלבומים ${menu7Hidden ? "מוסתר" : "מוצג"}. מנוע מוזיקה ${engineLabelHe}.`;
        return say(summary);
    }

    // Star (or no key) returns to the main menu, as before
    r.redirect(`${CONFIG.BASE_URL}/twiml`);
    res.type("text/xml").send(r.toString());
});

/**
 * More System Options Sub-menu: /chat/settings-more
 * Syncs remaining website toggles onto the phone: What's New, Menu 7 visibility, Music search engine.
 */
router.all("/settings-more", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";

    const prompt = isEn
        ? "More options. 1 to toggle the what's new call opener, 2 to hide or show Menu 7 Featured Albums, 3 to switch music search between SoundCloud and YouTube, Star to go back."
        : "אפשרויות נוספות. 1 להפעלה או כיבוי של הודעת מה חדש, 2 להסתרה או הצגה של תפריט 7 אלבומים מובילים, 3 להחלפת מנוע המוזיקה בין סאונדקלאוד ליוטיוב, כוכבית לחזרה.";

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/settings-more-action`,
        1,
        8,
        settingsVoiceOpts(user, isEn)
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

router.all("/settings-more-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;
    const say = (text) => playInterruptible(r, text, `${CONFIG.BASE_URL}/chat/settings-more`, settingsVoiceOpts(user, isEn))
        .then(() => res.type("text/xml").send(r.toString()));

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }
    if (key === "1") {
        const nextFlag = !isWhatsNewEnabled();
        await setWhatsNewEnabled(nextFlag);
        await updateUserSettings(caller, { whats_new_enabled: nextFlag });
        console.log(`[Settings] What's new announcement turned ${nextFlag ? "on" : "off"}`);
        return say(nextFlag
            ? (isEn ? "What's new is on. Calls will open with the latest Osim Historia episode and top headline." : "הודעת מה חדש הופעלה. השיחות ייפתחו בפרק האחרון של עושים היסטוריה ובכותרת המרכזית.")
            : (isEn ? "What's new is off. Calls will go straight to the main menu." : "הודעת מה חדש כובתה. השיחות יעברו ישר לתפריט הראשי."));
    }
    if (key === "2") {
        const nextHidden = !Boolean(user.settings?.hide_albums_menu);
        await updateUserSettings(caller, { hide_albums_menu: nextHidden });
        console.log(`[Settings] Menu 7 Featured Albums ${nextHidden ? "hidden" : "shown"}`);
        return say(nextHidden
            ? (isEn ? "Menu 7 Featured Albums is now hidden." : "תפריט 7 אלבומים מובילים הוסתר כעת.")
            : (isEn ? "Menu 7 Featured Albums is now shown on the main menu." : "תפריט 7 אלבומים מובילים מוצג כעת בתפריט הראשי."));
    }
    if (key === "3") {
        const isYt = String(user.settings?.search_engine || "").startsWith("ytsearch");
        const nextEngine = isYt ? "scsearch6:" : "ytsearch1:";
        await updateUserSettings(caller, { search_engine: nextEngine });
        console.log(`[Settings] Music search engine switched to ${nextEngine}`);
        return say(nextEngine === "ytsearch1:"
            ? (isEn ? "Music search engine switched to YouTube." : "מנוע חיפוש המוזיקה הוחלף ליוטיוב.")
            : (isEn ? "Music search engine switched to SoundCloud." : "מנוע חיפוש המוזיקה הוחלף לסאונדקלאוד."));
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

/**
 * AI Model Selection Sub-menu: /chat/models-menu
 * Digits 1-9 pick from the same model list the website shows (AVAILABLE_MODELS).
 */
const PHONE_MODEL_CHOICES = AVAILABLE_MODELS.slice(0, 9);

router.all("/models-menu", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const currentModel = user.settings?.model || "gemini-2.5-flash";

    console.log(`[Settings] 🤖 [Call: ${req.body.CallSid}] Opening Model Menu (Current: ${currentModel})`);

    const options = PHONE_MODEL_CHOICES
        .map((m, i) => `${i + 1}, ${isEn ? m.spoken : m.spokenHe}`)
        .join(". ");
    const prompt = isEn
        ? `AI model. Current model is ${spokenModel(currentModel, true)}. Press ${options}. Star to return.`
        : `מודל בינה מלאכותית. המודל הנוכחי הוא ${spokenModel(currentModel, false)}. לחץ ${options}. כוכבית לחזרה.`;

    await gatherPlayOrSay(
        r,
        prompt,
        `${CONFIG.BASE_URL}/chat/models-action`,
        1,
        8,
        settingsVoiceOpts(user, isEn)
    );

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

/**
 * AI Model Selection Action: /chat/models-action
 */
router.all("/models-action", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From;
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const key = req.body.Digits;

    console.log(`[Settings] 🔘 [Call: ${req.body.CallSid}] Model selected key: "${key}"`);

    if (key === "#") {
        r.redirect(`${CONFIG.BASE_URL}/voice-command`);
        return res.type("text/xml").send(r.toString());
    }

    if (key === "*") {
        r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
        return res.type("text/xml").send(r.toString());
    }

    const selected = PHONE_MODEL_CHOICES[Number(key) - 1];
    if (selected) {
        await updateUserSettings(caller, { model: selected.id });
        console.log(`[Settings] ✅ Model updated to: ${selected.id}`);
        const msg = isEn ? `Model set to ${selected.name}.` : `המודל הוגדר ל${selected.nameHe}.`;
        await playInterruptible(r, msg, `${CONFIG.BASE_URL}/chat/settings`, settingsVoiceOpts(user, isEn));
    }

    r.redirect(`${CONFIG.BASE_URL}/chat/settings`);
    res.type("text/xml").send(r.toString());
});

/**
 * Real-Time Gemini Live Conversation Mode (Twilio Media Streams)
 */
router.all("/live-call", async (req, res) => {
    const r = new VoiceResponse();
    const caller = req.body.From || "";
    const callSid = req.body.CallSid || "";
    const user = await getUser(caller);
    const isEn = user.settings?.language !== "he";
    const ttsOpts = getUserTtsOptions(user);

    const wsBase = CONFIG.BASE_URL.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    const wsTs = Date.now().toString();
    const wsToken = signMediaStreamToken(callSid, caller, wsTs);
    const wsParams = new URLSearchParams({
        caller,
        callSid,
        ts: wsTs,
        ...(wsToken ? { token: wsToken } : {})
    });
    const wsUrl = `${wsBase}/media-stream?${wsParams.toString()}`;

    const intro = isEn
        ? "Connecting live voice mode. Start speaking anytime, interrupt whenever you want, and press star when finished."
        : "מתחבר לשיחה חיה בזמן אמת. דבר חופשי בכל רגע, והקש כוכבית לסיום.";
    const ttsFile = await generateTTS(intro, { ...ttsOpts, isDynamic: false });
    if (ttsFile) {
        r.play(`${CONFIG.BASE_URL}/audio/${ttsFile}`);
    }

    const connect = r.connect();
    connect.stream({ url: wsUrl });

    r.redirect(`${CONFIG.BASE_URL}/chat/live-exit`);
    res.type("text/xml").send(r.toString());
});

router.all("/live-exit", (req, res) => {
    const r = new VoiceResponse();
    const callSid = req.body.CallSid;
    const target = (callSid && liveExitTargets.get(callSid)) || "/chat/menu";
    if (callSid) liveExitTargets.delete(callSid);
    r.redirect(`${CONFIG.BASE_URL}${target}`);
    res.type("text/xml").send(r.toString());
});

export default router;
