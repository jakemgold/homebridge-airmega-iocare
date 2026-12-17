import { Logger } from 'homebridge';
import { AuthError, AuthProvider, AuthTokens } from './auth';
import { SessionStore } from './sessionStore';
/**
 * The stored refresh token is missing, expired, or revoked. Unlike the
 * password login, nothing can recover this without the user approving the
 * plugin again on Coway's page.
 */
export declare class ReauthorizationRequiredError extends AuthError {
}
export interface DeviceFlowEndpoints {
    deviceAuthorization: string;
    token: string;
    revocation?: string;
}
export interface DeviceAuthorization {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
    interval: number;
}
export type PollResult = {
    status: 'pending';
    interval: number;
} | {
    status: 'approved';
    tokens: AuthTokens;
} | {
    status: 'denied';
} | {
    status: 'expired';
};
export declare const MAX_LINK_POLL_INTERVAL_S = 60;
export declare const REAUTHORIZE_MESSAGE = "Coway sign-in has expired. Open the plugin settings in the Homebridge UI and link your Coway account again.";
/** True once Coway has issued this plugin's client_id. */
export declare function deviceFlowAvailable(): boolean;
/**
 * Read the device-flow endpoints from Coway's discovery document, as the
 * integration guide asks, instead of hard-coding them. Cached for a day.
 */
export declare function getEndpoints(log: Logger): Promise<DeviceFlowEndpoints>;
/** Step 1: ask Coway for a code the user approves on their phone. */
export declare function requestDeviceAuthorization(endpoints: DeviceFlowEndpoints, deviceId: string, log: Logger): Promise<DeviceAuthorization>;
/**
 * Step 3: one poll of the token endpoint. Callers wait `interval` seconds
 * between polls, using the interval each result returns. Not retried
 * internally: the next poll is the retry.
 */
export declare function pollForTokens(endpoints: DeviceFlowEndpoints, deviceCode: string, interval: number): Promise<PollResult>;
/**
 * Exchange a refresh token for new tokens. Coway may rotate the refresh token
 * on any refresh, so callers must store the returned one unconditionally.
 */
export declare function refreshSessionTokens(endpoints: DeviceFlowEndpoints, refreshToken: string, log: Logger): Promise<AuthTokens>;
/**
 * End the session on Coway's side. Best-effort, per the integration guide:
 * if it fails, the caller still drops its stored tokens and lets them expire.
 */
export declare function revokeRefreshToken(endpoints: DeviceFlowEndpoints, refreshToken: string, log: Logger): Promise<void>;
/**
 * Tokens from the device flow's stored session. There is no unattended way
 * to sign in again, so a dead refresh token surfaces as
 * ReauthorizationRequiredError and clears the stored tokens.
 */
export declare class DeviceFlowAuth implements AuthProvider {
    private readonly store;
    private readonly log;
    readonly canReLogin = false;
    readonly method = "with your linked Coway account";
    constructor(store: SessionStore, log: Logger);
    login(): Promise<AuthTokens>;
    /**
     * The settings page can unlink or relink the account while Homebridge runs,
     * so the session file decides which refresh token is current, not the
     * caller's copy. A refresh only saves or clears tokens while the file still
     * holds the token it started with. Otherwise a stale refresh could restore
     * an unlinked account or erase a newly linked one, and a dead token would be
     * sent to Coway again on every poll.
     */
    refresh(refreshToken: string): Promise<AuthTokens>;
}
