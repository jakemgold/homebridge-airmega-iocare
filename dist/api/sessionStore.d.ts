import { AuthTokens } from './auth';
/**
 * The device-flow session as stored on disk. Tokens are optional because the
 * file outlives an unlink: deviceId must stay stable for the life of the
 * installation, so Coway updates one server-side session instead of piling up
 * a new one per sign-in.
 */
export interface StoredSession {
    version: 1;
    deviceId: string;
    accessToken?: string;
    refreshToken?: string;
    accessExpiresAt?: number;
    linkedAt?: string;
}
/**
 * Persists the device-flow session in its own directory under Homebridge's
 * storage path. Both the plugin and its settings-page server read and write
 * it, and Coway may rotate the refresh token on every refresh, so every save
 * replaces the whole file atomically (write a temp file, then rename) with
 * owner-only permissions.
 */
export declare class SessionStore {
    private readonly dir;
    private readonly file;
    constructor(dir: string);
    load(): StoredSession;
    /** Read-only: never creates or rewrites the file. */
    hasSession(): boolean;
    deviceId(): string;
    saveTokens(tokens: AuthTokens, linked?: boolean): void;
    clearTokens(): void;
    /**
     * The stored session, or undefined when there is none yet. A file that
     * isn't valid JSON or isn't a session holds nothing usable, so it counts as
     * none. Any other read failure (permissions, for example) throws: replacing
     * a file we can't read could destroy a working sign-in.
     */
    private read;
    private write;
}
