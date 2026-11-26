// ==============================================================================
// Structured Failure Logger & Lightweight Bandwidth Tracker
// Zero extra outbound network overhead — inspectable via Render logs or /admin/fail-logs
// ==============================================================================

const MAX_FAILURE_LOGS = 100;
const failureLogs = [];

export const metrics = {
    startedAt: new Date().toISOString(),
    totalWebhookRequests: 0,
    totalAudioRequests: 0,
    approxOutboundBytes: 0,
    twilioFallbackTriggers: 0,
    failCount: 0
};

/**
 * Record a structured failure event for diagnostics and Render console logging.
 */
export function recordFailure(category, message, meta = {}) {
    const entry = {
        ts: new Date().toISOString(),
        category: String(category || "UNKNOWN"),
        message: String(message || "Unknown error").slice(0, 300),
        callSid: meta.callSid || null,
        path: meta.path || null,
        status: meta.status || null,
        detail: meta.detail ? String(meta.detail).slice(0, 300) : null
    };

    failureLogs.unshift(entry);
    if (failureLogs.length > MAX_FAILURE_LOGS) {
        failureLogs.length = MAX_FAILURE_LOGS;
    }
    metrics.failCount++;

    const callPart = entry.callSid ? ` [Call: ${entry.callSid}]` : "";
    const pathPart = entry.path ? ` [${entry.path}]` : "";
    const detailPart = entry.detail ? ` | ${entry.detail}` : "";
    console.error(`[FAIL] [${entry.ts}] [${entry.category}]${callPart}${pathPart} ${entry.message}${detailPart}`);
    return entry;
}

export function trackOutboundBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n > 0) metrics.approxOutboundBytes += n;
}

export function getFailureSummary(limit = 30) {
    return {
        startedAt: metrics.startedAt,
        totalWebhookRequests: metrics.totalWebhookRequests,
        totalAudioRequests: metrics.totalAudioRequests,
        approxOutboundMB: Number((metrics.approxOutboundBytes / (1024 * 1024)).toFixed(2)),
        twilioFallbackTriggers: metrics.twilioFallbackTriggers,
        failCount: metrics.failCount,
        recentFailures: failureLogs.slice(0, Math.min(limit, MAX_FAILURE_LOGS))
    };
}
