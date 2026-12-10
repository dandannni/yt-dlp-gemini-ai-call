import crypto from "node:crypto";
import { CONFIG, normalizePhone } from "../config.js";
import { isCallerVerified, getAdminAuthConfig } from "../db.js";

const SESSION_COOKIE_NAME = "voiceos_app_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RATE_WINDOW_MS = 15 * 60 * 1000;          // 15 minutes
const MAX_ATTEMPTS_PER_PHONE = 5;
const MAX_ATTEMPTS_PER_IP = 10;

// Ephemeral fallback ensures tokens cannot be forged with a hardcoded secret if neither env var is set
const SESSION_SECRET = process.env.APP_SESSION_SECRET || CONFIG.TWILIO_AUTH_TOKEN || crypto.randomBytes(32).toString("hex");

// In-memory brute-force protection map: key -> { count, resetAt, lockedUntil }
const loginAttempts = new Map();

function pruneLoginAttempts() {
    if (loginAttempts.size < 400) return;
    const now = Date.now();
    for (const [k, v] of loginAttempts.entries()) {
        if (v.resetAt < now && (!v.lockedUntil || v.lockedUntil < now)) {
            loginAttempts.delete(k);
        }
    }
}

export function getClientIp(req) {
    return req.ip || req.socket?.remoteAddress || "unknown";
}

export function isValidPin(pin) {
    const clean = String(pin || "").trim();
    return /^[A-Za-z0-9!@#$%^&*._-]{4,32}$/.test(clean);
}

export function hashPin(pin) {
    const clean = String(pin || "").trim();
    if (!isValidPin(clean)) {
        throw new Error("Admin code must be 4 to 32 characters (letters, numbers, or basic symbols)");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(clean, salt, 64).toString("hex");
    return { salt, hash, updatedAt: Date.now() };
}

export function verifyPinHash(pin, record) {
    if (!record || !record.salt || !record.hash) return false;
    try {
        const derived = crypto.scryptSync(String(pin || "").trim(), String(record.salt), 64);
        const expected = Buffer.from(String(record.hash), "hex");
        if (derived.length !== expected.length) return false;
        return crypto.timingSafeEqual(derived, expected);
    } catch (_) {
        return false;
    }
}

function safeStringEqual(a, b) {
    const digA = crypto.createHash("sha256").update(String(a || "")).digest();
    const digB = crypto.createHash("sha256").update(String(b || "")).digest();
    return crypto.timingSafeEqual(digA, digB);
}

function getBootstrapPin() {
    const envPin = (process.env.ADMIN_PIN || "").trim();
    if (envPin) return { pin: envPin, source: "ADMIN_PIN" };

    // No hardcoded default: set ADMIN_PIN on the server to log in the first time.
    return null;
}

export function isAuthorizedPhone(phone) {
    const norm = normalizePhone(phone);
    if (!norm) return false;
    const adminPhone = process.env.ADMIN_PHONE ? normalizePhone(process.env.ADMIN_PHONE) : null;
    return isCallerVerified(norm) || Boolean(adminPhone && norm === adminPhone);
}

export async function verifyLoginPin(normalizedPhone, pin) {
    const cleanPin = String(pin || "").trim();
    if (!cleanPin) return false;

    const authCfg = await getAdminAuthConfig();
    const pins = authCfg?.pins || {};

    if (pins[normalizedPhone]) {
        return verifyPinHash(cleanPin, pins[normalizedPhone]);
    }

    // Bootstrap fallback is active only when NO hashed PIN exists in DB yet
    if (Object.keys(pins).length === 0) {
        const boot = getBootstrapPin();
        if (!boot) {
            console.warn("[Auth] ⚠️ No PIN stored and ADMIN_PIN is not set. Set ADMIN_PIN to enable first login.");
            return false;
        }
        return safeStringEqual(cleanPin, boot.pin);
    }

    return false;
}

export function checkLoginRateLimit(ip, normalizedPhone) {
    const now = Date.now();
    const keys = [
        { key: `ip:${ip}`, max: MAX_ATTEMPTS_PER_IP },
        { key: `pair:${ip}|${normalizedPhone || "invalid"}`, max: MAX_ATTEMPTS_PER_PHONE }
    ];

    for (const { key } of keys) {
        const rec = loginAttempts.get(key);
        if (rec && rec.lockedUntil && rec.lockedUntil > now) {
            return {
                limited: true,
                retryAfterSeconds: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000))
            };
        }
    }
    return { limited: false, retryAfterSeconds: 0 };
}

export function recordFailedLogin(ip, normalizedPhone) {
    pruneLoginAttempts();
    const now = Date.now();
    const keys = [
        { key: `ip:${ip}`, max: MAX_ATTEMPTS_PER_IP },
        { key: `pair:${ip}|${normalizedPhone || "invalid"}`, max: MAX_ATTEMPTS_PER_PHONE }
    ];

    for (const { key, max } of keys) {
        let rec = loginAttempts.get(key);
        if (!rec || rec.resetAt < now) {
            rec = { count: 0, resetAt: now + RATE_WINDOW_MS, lockedUntil: 0 };
        }
        rec.count++;
        if (rec.count >= max) {
            rec.lockedUntil = now + RATE_WINDOW_MS;
        }
        loginAttempts.set(key, rec);
    }
}

export function clearFailedLogin(ip, normalizedPhone) {
    loginAttempts.delete(`pair:${ip}|${normalizedPhone || "invalid"}`);
    loginAttempts.delete(`ip:${ip}`);
}

function signSessionToken(phone) {
    const now = Date.now();
    const payload = {
        phone,
        iat: now,
        exp: now + SESSION_TTL_MS
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
    const sig = crypto
        .createHmac("sha256", SESSION_SECRET)
        .update(payloadB64)
        .digest("base64url");
    return `${payloadB64}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== "string") return null;
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0) return null;
    const payloadB64 = token.slice(0, dotIdx);
    const providedSig = token.slice(dotIdx + 1);
    if (!payloadB64 || !providedSig) return null;

    const expectedSig = crypto
        .createHmac("sha256", SESSION_SECRET)
        .update(payloadB64)
        .digest("base64url");

    const bufProvided = Buffer.from(providedSig, "utf-8");
    const bufExpected = Buffer.from(expectedSig, "utf-8");
    if (bufProvided.length !== bufExpected.length) return null;
    if (!crypto.timingSafeEqual(bufProvided, bufExpected)) return null;

    try {
        const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
        if (!parsed || !parsed.phone || !parsed.exp || parsed.exp <= Date.now()) {
            return null;
        }
        return parsed;
    } catch (_) {
        return null;
    }
}

export function parseCookies(req) {
    const raw = req.headers?.cookie;
    const result = {};
    if (!raw) return result;
    for (const part of raw.split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        try {
            result[name] = decodeURIComponent(val);
        } catch (_) {
            result[name] = val;
        }
    }
    return result;
}

function isHttpsRequest(req) {
    const fwdProto = (req.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
    return Boolean(req.secure || fwdProto === "https");
}

export function setSessionCookie(req, res, phone) {
    const token = signSessionToken(phone);
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const parts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        "HttpOnly",
        "SameSite=Strict",
        "Path=/app",
        `Max-Age=${maxAgeSec}`
    ];
    if (isHttpsRequest(req)) parts.push("Secure");
    res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(req, res) {
    const parts = [
        `${SESSION_COOKIE_NAME}=`,
        "HttpOnly",
        "SameSite=Strict",
        "Path=/app",
        "Max-Age=0"
    ];
    if (isHttpsRequest(req)) parts.push("Secure");
    res.setHeader("Set-Cookie", parts.join("; "));
}

export function appMiddleware(req, res, next) {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE_NAME];
    const payload = verifySessionToken(token);
    if (!payload || !isAuthorizedPhone(payload.phone)) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    req.appUser = { phone: normalizePhone(payload.phone) };
    next();
}
