"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionStore = void 0;
const crypto_1 = require("crypto");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const SESSION_FILE = 'coway-session.json';
/**
 * Persists the device-flow session in its own directory under Homebridge's
 * storage path. Both the plugin and its settings-page server read and write
 * it, and Coway may rotate the refresh token on every refresh, so every save
 * replaces the whole file atomically (write a temp file, then rename) with
 * owner-only permissions.
 */
class SessionStore {
    dir;
    file;
    constructor(dir) {
        this.dir = dir;
        this.file = path_1.default.join(dir, SESSION_FILE);
    }
    load() {
        const existing = this.read();
        if (existing)
            return existing;
        const fresh = { version: 1, deviceId: (0, crypto_1.randomUUID)() };
        this.write(fresh);
        return fresh;
    }
    /** Read-only: never creates or rewrites the file. */
    hasSession() {
        return !!this.read()?.refreshToken;
    }
    deviceId() {
        return this.load().deviceId;
    }
    saveTokens(tokens, linked = false) {
        const current = this.load();
        this.write({
            ...current,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessExpiresAt: tokens.expiresAt,
            linkedAt: linked ? new Date().toISOString() : current.linkedAt,
        });
    }
    clearTokens() {
        const { deviceId } = this.load();
        this.write({ version: 1, deviceId });
    }
    /**
     * The stored session, or undefined when there is none yet. A file that
     * isn't valid JSON or isn't a session holds nothing usable, so it counts as
     * none. Any other read failure (permissions, for example) throws: replacing
     * a file we can't read could destroy a working sign-in.
     */
    read() {
        let text;
        try {
            text = fs_1.default.readFileSync(this.file, 'utf8');
        }
        catch (err) {
            if (err.code === 'ENOENT')
                return undefined;
            throw err;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            return undefined; // Not JSON: no session.
        }
        if (!parsed || parsed.version !== 1 || typeof parsed.deviceId !== 'string' || !parsed.deviceId) {
            return undefined;
        }
        const session = { version: 1, deviceId: parsed.deviceId };
        // Keep the tokens only when they're usable. Anything else (a hand edit, a
        // future format) means "not linked", and the device ID survives.
        if (isNonEmptyString(parsed.refreshToken)) {
            session.refreshToken = parsed.refreshToken;
            if (isNonEmptyString(parsed.accessToken) && Number.isFinite(parsed.accessExpiresAt)) {
                session.accessToken = parsed.accessToken;
                session.accessExpiresAt = parsed.accessExpiresAt;
            }
        }
        if (typeof parsed.linkedAt === 'string')
            session.linkedAt = parsed.linkedAt;
        return session;
    }
    write(session) {
        fs_1.default.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs_1.default.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
        fs_1.default.renameSync(tmp, this.file);
    }
}
exports.SessionStore = SessionStore;
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
//# sourceMappingURL=sessionStore.js.map