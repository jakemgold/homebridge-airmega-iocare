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
        try {
            const parsed = JSON.parse(fs_1.default.readFileSync(this.file, 'utf8'));
            if (parsed && parsed.version === 1 && typeof parsed.deviceId === 'string') {
                return parsed;
            }
        }
        catch {
            // Missing or unreadable: start a fresh session record below.
        }
        const fresh = { version: 1, deviceId: (0, crypto_1.randomUUID)() };
        this.write(fresh);
        return fresh;
    }
    hasSession() {
        return !!this.load().refreshToken;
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
    write(session) {
        fs_1.default.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs_1.default.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
        fs_1.default.renameSync(tmp, this.file);
    }
}
exports.SessionStore = SessionStore;
//# sourceMappingURL=sessionStore.js.map