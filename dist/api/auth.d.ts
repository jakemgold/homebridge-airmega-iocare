export interface AuthTokens {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
}
export declare const COWAY_AUTH_HOST = "id.coway.com";
export declare class AuthError extends Error {
}
export declare class RateLimitedError extends Error {
}
export declare const RATE_LIMIT_BACKOFF_MS: number;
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
export declare function assertCowayHost(rawUrl: string, expectedHost: string, context: string): void;
