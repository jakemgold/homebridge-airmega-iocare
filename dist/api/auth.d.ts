import { Logger } from 'homebridge';
export interface AuthTokens {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
}
export interface LoginParams {
    username: string;
    password: string;
    skipPasswordChange: boolean;
    log: Logger;
}
export declare const COWAY_AUTH_HOST = "id.coway.com";
export declare class AuthError extends Error {
}
export declare class PasswordExpiredError extends Error {
}
export declare class RateLimitedError extends Error {
}
export declare const RATE_LIMIT_BACKOFF_MS: number;
/**
 * How the client obtains and renews Coway tokens: the password login below,
 * or Coway's device authorization (see deviceFlow.ts).
 */
export interface AuthProvider {
    /** Tokens for a new session. */
    login(): Promise<AuthTokens>;
    /** New tokens from the current refresh token. */
    refresh(refreshToken: string): Promise<AuthTokens>;
    /**
     * Whether login() can recover a rejected refresh token without the user.
     * The password login can; the device flow needs the user to approve again.
     */
    readonly canReLogin: boolean;
    /** How the plugin signs in, for the login log line. */
    readonly method: string;
}
export declare class PasswordAuth implements AuthProvider {
    private readonly params;
    readonly canReLogin = true;
    readonly method = "with your IoCare+ password";
    constructor(params: LoginParams);
    login(): Promise<AuthTokens>;
    refresh(refreshToken: string): Promise<AuthTokens>;
}
/**
 * Run the IoCare+ OAuth-style login flow:
 *  1. GET the keycloak login page; capture cookies and the form action URL
 *     (which contains a session_code).
 *  2. POST username + password to that action URL. Then either:
 *     - Coway responds with a "Password change message" page: if the caller
 *       opted in to skipping, POST the skip-form once; axios follows the
 *       redirect to .../redirect_bridge_empty.html?code=<auth_code> and we
 *       read the auth code off the final request path.
 *     - Otherwise, get the auth code from the r2 login (see authenticateViaR2).
 *  3. POST the auth code to /com/token to exchange for access + refresh tokens.
 */
export declare function performLogin(params: LoginParams): Promise<AuthTokens>;
export declare function refreshAccessToken(refreshToken: string, log: Logger): Promise<AuthTokens>;
/**
 * Throw an AuthError if `rawUrl` doesn't parse, or if its host isn't the one
 * we expect. We use this to check URLs we extracted from Coway's HTML before
 * we either send credentials to them or extract auth codes from them — closes
 * a defense-in-depth gap in case Coway's auth pages are ever compromised or
 * the response is tampered with at the TLS boundary.
 */
export declare function assertCowayHost(rawUrl: string, expectedHost: string, context: string): void;
