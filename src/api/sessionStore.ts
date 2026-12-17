import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { AuthTokens } from './auth';

const SESSION_FILE = 'coway-session.json';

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
  accessExpiresAt?: number; // epoch ms
  linkedAt?: string; // ISO time of the user's approval
}

/**
 * Persists the device-flow session in its own directory under Homebridge's
 * storage path. Both the plugin and its settings-page server read and write
 * it, and Coway may rotate the refresh token on every refresh, so every save
 * replaces the whole file atomically (write a temp file, then rename) with
 * owner-only permissions.
 */
export class SessionStore {
  private readonly file: string;

  constructor(private readonly dir: string) {
    this.file = path.join(dir, SESSION_FILE);
  }

  load(): StoredSession {
    const existing = this.read();
    if (existing) return existing;
    const fresh: StoredSession = { version: 1, deviceId: randomUUID() };
    this.write(fresh);
    return fresh;
  }

  /** Read-only: never creates or rewrites the file. */
  hasSession(): boolean {
    return !!this.read()?.refreshToken;
  }

  deviceId(): string {
    return this.load().deviceId;
  }

  saveTokens(tokens: AuthTokens, linked = false): void {
    const current = this.load();
    this.write({
      ...current,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: tokens.expiresAt,
      linkedAt: linked ? new Date().toISOString() : current.linkedAt,
    });
  }

  clearTokens(): void {
    const { deviceId } = this.load();
    this.write({ version: 1, deviceId });
  }

  /**
   * The stored session, or undefined when there is none yet. A file that
   * isn't valid JSON or isn't a session holds nothing usable, so it counts as
   * none. Any other read failure (permissions, for example) throws: replacing
   * a file we can't read could destroy a working sign-in.
   */
  private read(): StoredSession | undefined {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined; // Not JSON: no session.
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.deviceId !== 'string' || !parsed.deviceId) {
      return undefined;
    }
    const session: StoredSession = { version: 1, deviceId: parsed.deviceId };
    // Keep the tokens only when they're usable. Anything else (a hand edit, a
    // future format) means "not linked", and the device ID survives.
    if (isNonEmptyString(parsed.refreshToken)) {
      session.refreshToken = parsed.refreshToken;
      if (isNonEmptyString(parsed.accessToken) && Number.isFinite(parsed.accessExpiresAt)) {
        session.accessToken = parsed.accessToken;
        session.accessExpiresAt = parsed.accessExpiresAt;
      }
    }
    if (typeof parsed.linkedAt === 'string') session.linkedAt = parsed.linkedAt;
    return session;
  }

  private write(session: StoredSession): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
