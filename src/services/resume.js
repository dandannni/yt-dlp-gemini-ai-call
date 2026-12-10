// ==============================================================================
// "Continue where I left off"
// Picks the most recent unfinished song, podcast or chat for a caller so the
// main menu can offer a one-key resume (9) after a dropped call or a call back.
// ==============================================================================

// How long an unfinished activity stays on offer in the main menu (default 24h)
const RESUME_WINDOW_MS = Math.max(1, parseFloat(process.env.RESUME_WINDOW_HOURS) || 24) * 60 * 60 * 1000;

// Songs shorter than this into the track just restart, so they are not worth offering
const MIN_SONG_OFFSET_SEC = 15;
const MIN_PODCAST_OFFSET_SEC = 10;

// callSid -> offset (seconds) to apply once /music/wait-loop resolves a re-searched song
const pendingSongOffsets = new Map();

export function setPendingSongOffset(callSid, offset) {
    if (!callSid) return;
    pendingSongOffsets.set(callSid, { offset: Math.max(0, Number(offset) || 0), at: Date.now() });
    // Prune stale entries (abandoned searches)
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingSongOffsets.entries()) {
        if (v.at < cutoff) pendingSongOffsets.delete(k);
    }
}

// A song lookup gives up after ~35s, so an older pending offset belongs to an abandoned resume
// and must not leak into the next, unrelated song search on the same call.
const PENDING_OFFSET_TTL_MS = 60 * 1000;

export function consumePendingSongOffset(callSid) {
    const entry = pendingSongOffsets.get(callSid);
    if (!entry) return 0;
    pendingSongOffsets.delete(callSid);
    return Date.now() - entry.at <= PENDING_OFFSET_TTL_MS ? entry.offset : 0;
}

/**
 * Returns the single most recent resumable activity, or null.
 * { type: "song" | "podcast" | "chat", title, offset, updatedAt, data }
 */
export function getResumeCandidate(user, now = Date.now()) {
    if (!user) return null;
    const candidates = [];

    const song = user.last_song;
    if (song?.title && (song.offset || 0) >= MIN_SONG_OFFSET_SEC && song.updatedAt) {
        candidates.push({ type: "song", title: song.title, offset: song.offset, updatedAt: song.updatedAt, data: song });
    }

    const pod = user.last_podcast;
    if (pod?.audioUrl && (pod.offset || 0) >= MIN_PODCAST_OFFSET_SEC && pod.updatedAt) {
        candidates.push({ type: "podcast", title: pod.title || pod.podcastTitle || "", offset: pod.offset, updatedAt: pod.updatedAt, data: pod });
    }

    const history = Array.isArray(user.chat_history) ? user.chat_history : [];
    if (history.length > 0 && user.last_chat_at) {
        candidates.push({ type: "chat", title: "", offset: 0, updatedAt: user.last_chat_at, data: null });
    }

    const fresh = candidates.filter(c => now - c.updatedAt <= RESUME_WINDOW_MS);
    if (fresh.length === 0) return null;
    fresh.sort((a, b) => b.updatedAt - a.updatedAt);
    return fresh[0];
}

/**
 * Short, static (cacheable) main-menu offer. The title is spoken only after the caller presses 9,
 * so the main menu never waits on dynamic text-to-speech.
 */
export function getResumeOfferText(type, isEn) {
    if (isEn) {
        if (type === "song") return "Press 9 to continue your song.";
        if (type === "podcast") return "Press 9 to continue your podcast.";
        return "Press 9 to continue your chat.";
    }
    if (type === "song") return "לחץ 9 להמשך השיר.";
    if (type === "podcast") return "לחץ 9 להמשך הפודקאסט.";
    return "לחץ 9 להמשך השיחה.";
}

export function formatResumeTime(offsetSeconds, isEn) {
    const total = Math.max(0, Math.floor(offsetSeconds || 0));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    if (isEn) {
        if (mins === 0) return `${secs} seconds`;
        if (secs < 10) return `${mins} minute${mins === 1 ? "" : "s"}`;
        return `${mins} minute${mins === 1 ? "" : "s"} and ${secs} seconds`;
    }
    if (mins === 0) return `${secs} שניות`;
    return mins === 1 ? "דקה אחת" : `${mins} דקות`;
}
