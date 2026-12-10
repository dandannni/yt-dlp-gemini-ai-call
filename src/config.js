import fs from "fs";
import path from "path";

// Load .env natively in Node 20+ without requiring external package
try {
    if (typeof process.loadEnvFile === "function" && fs.existsSync(".env")) {
        process.loadEnvFile();
    } else {
        const dotenv = await import("dotenv");
        dotenv.default?.config?.() || dotenv.config?.();
    }
} catch (_) {}

const explicitPublicUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");

const GEMINI_KEY_ENV_NAMES = [
    "GEMINI_API_KEY",
    "GEMINI_API_KEY_2",
    "GEMINI_API_KEY_3",
    "GEMINI_API_KEY_4",
    "GEMINI_API_KEY_5",
    "GEMINI_API_KEY_6"
];

function collectGeminiKeys() {
    const raw = [
        process.env.GEMINI_API_KEY,
        process.env.GEMINI_API_KEY_1,
        process.env.GEMINI_API_KEY_2,
        process.env.GEMINI_API_KEY_3,
        process.env.GEMINI_API_KEY_4,
        process.env.GEMINI_API_KEY_5,
        process.env.GEMINI_API_KEY_6,
        process.env.GOOGLE_API_KEY,
        ...(process.env.GEMINI_API_KEYS ? process.env.GEMINI_API_KEYS.split(",") : [])
    ];
    return Array.from(
        new Set(
            raw
                .map(k => (k || "").trim().replace(/^["']|["']$/g, "").trim())
                .filter(Boolean)
        )
    );
}

export function getGeminiKeySlotsStatus() {
    return GEMINI_KEY_ENV_NAMES.map((envName, idx) => {
        const val = idx === 0
            ? (process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY_1 || "").trim()
            : (process.env[envName] || "").trim();
        return {
            slot: idx + 1,
            envName,
            configured: Boolean(val)
        };
    });
}

export const CONFIG = {
    PORT: process.env.PORT || 3000,
    LOCKED_BASE_URL: Boolean(explicitPublicUrl),
    BASE_URL: explicitPublicUrl || `http://localhost:${process.env.PORT || 3000}`,
    DOWNLOAD_DIR: process.env.DOWNLOAD_DIR || (process.platform === "win32" ? "tmp" : "/tmp"),
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    VERIFIED_CALLERS: [
        "+972548498889",
        "+972554402506",
        "+972525585720",
        "+972528263032",
        "+972583230268"
    ],
    GEMINI_KEYS: collectGeminiKeys(),
    // Admin secret for /admin/* endpoints. No hardcoded fallback: if neither is set, admin endpoints are disabled.
    ADMIN_SECRET: (process.env.ADMIN_SECRET || process.env.TWILIO_AUTH_TOKEN || "").trim(),
    MONGODB_URI: (process.env.MONGODB_URI || "").trim()
};

if (!fs.existsSync(CONFIG.DOWNLOAD_DIR)) {
    try {
        fs.mkdirSync(CONFIG.DOWNLOAD_DIR, { recursive: true });
    } catch (e) {
        console.error("Failed to create DOWNLOAD_DIR:", e.message);
    }
}

/**
 * Resolve a user-supplied file name inside baseDir without allowing path traversal.
 * Returns the absolute path, or null if the name is not a plain file name.
 */
export function resolveSafeFilePath(baseDir, rawName) {
    const name = String(rawName ?? "");
    if (!name || name.length > 200 || /[\\/\0]/.test(name) || name === "." || name === ".." || name !== path.basename(name)) {
        return null;
    }
    const root = path.resolve(baseDir);
    const full = path.resolve(root, name);
    if (path.dirname(full) !== root) return null;
    return full;
}

export function isHebrewText(text) {
    return /[\u0590-\u05FF]/.test(text || "");
}

/**
 * Normalize phone numbers to E.164 (e.g. "054-849-8889" -> "+972548498889").
 * Returns null if the resulting value is not a valid E.164 number.
 */
export function normalizePhone(raw) {
    if (raw === null || raw === undefined) return null;
    let s = String(raw).trim().replace(/[\s\-().]/g, "");
    if (!s) return null;
    if (s.startsWith("00")) s = "+" + s.slice(2);
    if (/^0[2-9]\d{7,8}$/.test(s)) {
        s = "+972" + s.slice(1);
    } else if (/^972\d{8,9}$/.test(s)) {
        s = "+" + s;
    }
    return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}
