// ------------------------------------------------------------------------------
// Keep-Alive: stops Render free-tier cold starts.
//
// Render spins a free web service down after 15 minutes with no inbound HTTP
// traffic, and the next Twilio call then waits 30-60s for the container to boot.
// While the server is up, it pings its own public URL every few minutes so the
// request comes back in through Render's edge and counts as inbound traffic.
//
// Cost: free. One always-on free service uses at most ~744 of the 750 free
// instance hours Render gives each workspace per month.
//
// Env:
//   KEEPALIVE=off                 disable the self-ping
//   KEEPALIVE_INTERVAL_MIN=10     minutes between pings (1-14, default 10)
// ------------------------------------------------------------------------------

const DEFAULT_INTERVAL_MIN = 10;

export function startKeepAlive() {
    const flag = String(process.env.KEEPALIVE || "").trim().toLowerCase();
    if (["off", "false", "0", "no"].includes(flag)) {
        console.log("[KeepAlive] Disabled by KEEPALIVE env var.");
        return null;
    }

    // Only Render sets RENDER_EXTERNAL_URL; PUBLIC_URL is the manual override.
    const baseUrl = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || "").trim().replace(/\/$/, "");
    if (!baseUrl || /localhost|127\.0\.0\.1/.test(baseUrl)) {
        console.log("[KeepAlive] No public URL (not on Render), self-ping skipped.");
        return null;
    }

    const parsed = Number(process.env.KEEPALIVE_INTERVAL_MIN);
    const intervalMin = Number.isFinite(parsed) && parsed >= 1 && parsed <= 14 ? parsed : DEFAULT_INTERVAL_MIN;
    const target = `${baseUrl}/ping`;

    const ping = async () => {
        try {
            const res = await fetch(target, {
                headers: { "user-agent": "voice-os-keepalive" },
                signal: AbortSignal.timeout(15000)
            });
            if (!res.ok) console.warn(`[KeepAlive] ${target} -> HTTP ${res.status}`);
        } catch (err) {
            console.warn(`[KeepAlive] Ping failed: ${err.message}`);
        }
    };

    const timer = setInterval(ping, intervalMin * 60 * 1000);
    timer.unref?.();
    console.log(`[KeepAlive] Pinging ${target} every ${intervalMin} min to prevent cold starts.`);
    return timer;
}
