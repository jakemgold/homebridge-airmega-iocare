import { URL } from 'url';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
}

export const COWAY_AUTH_HOST = 'id.coway.com';

export class AuthError extends Error {}
export class RateLimitedError extends Error {}

// How long to stay away after a RateLimitedError: the full hour Coway's own
// error message asks for. Retrying sooner deepens the block.
export const RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;

/**
 * How the client obtains and renews Coway tokens. Coway's device
 * authorization (see deviceFlow.ts) is the only sign-in it offers integrations.
 */
export interface AuthProvider {
  /** Tokens for a new session. */
  login(): Promise<AuthTokens>;
  /** New tokens from the current refresh token. */
  refresh(refreshToken: string): Promise<AuthTokens>;
}

/**
 * Throw an AuthError if `rawUrl` doesn't parse, isn't HTTPS, or isn't on the
 * host we expect. The sign-in endpoints come from Coway's discovery document,
 * and tokens must only ever go to Coway's own sign-in host.
 */
export function assertCowayHost(rawUrl: string, expectedHost: string, context: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AuthError(`Coway returned an invalid URL for ${context}.`);
  }
  if (parsed.hostname !== expectedHost) {
    throw new AuthError(
      `Coway ${context} URL host mismatch: expected ${expectedHost}, got ${parsed.hostname}.`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new AuthError(
      `Coway ${context} URL is not HTTPS: got ${parsed.protocol}.`,
    );
  }
}
