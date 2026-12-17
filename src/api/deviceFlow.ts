import axios, { AxiosResponse } from 'axios';
import { Logger } from 'homebridge';
import { URLSearchParams } from 'url';

import {
  AuthError, AuthProvider, AuthTokens, COWAY_AUTH_HOST, RateLimitedError, assertCowayHost,
} from './auth';
import { DEVICE_FLOW_CLIENT_ID, DeviceFlow, Header } from './endpoints';
import { baseRequestConfig, withRetry } from './http';
import { redactBody } from './redact';
import { SessionStore } from './sessionStore';

/**
 * The stored refresh token is missing, expired, or revoked. Unlike the
 * password login, nothing can recover this without the user approving the
 * plugin again on Coway's page.
 */
export class ReauthorizationRequiredError extends AuthError {}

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
  expiresIn: number; // seconds
  interval: number; // seconds
}

export type PollResult =
  | { status: 'pending'; interval: number }
  | { status: 'approved'; tokens: AuthTokens }
  | { status: 'denied' }
  | { status: 'expired' };

// RFC 8628 defaults: poll no faster than 5 seconds, and add 5 seconds to the
// interval on every slow_down. A code lives 10 minutes unless Coway says
// otherwise.
const MIN_POLL_INTERVAL_S = 5;
const SLOW_DOWN_STEP_S = 5;
// Ceiling for the approval-check interval when a check fails to connect and
// the caller backs off (RFC 8628 section 3.5).
export const MAX_LINK_POLL_INTERVAL_S = 60;
const DEFAULT_CODE_LIFETIME_S = 600;
const DEFAULT_ACCESS_LIFETIME_S = 3600;

// Refresh a stored access token when it has under this long to live, matching
// the password login's proactive refresh window in CowayClient.
const ACCESS_REFRESH_LEAD_MS = 5 * 60 * 1000;

const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
let discoveryCache: { fetchedAt: number; endpoints: DeviceFlowEndpoints } | undefined;

export const REAUTHORIZE_MESSAGE =
  'Coway sign-in has expired. Open the plugin settings in the Homebridge UI and link your Coway account again.';

/** True once Coway has issued this plugin's client_id. */
export function deviceFlowAvailable(): boolean {
  return DEVICE_FLOW_CLIENT_ID.length > 0;
}

/**
 * Read the device-flow endpoints from Coway's discovery document, as the
 * integration guide asks, instead of hard-coding them. Cached for a day.
 */
export async function getEndpoints(log: Logger): Promise<DeviceFlowEndpoints> {
  if (discoveryCache && Date.now() - discoveryCache.fetchedAt < DISCOVERY_TTL_MS) {
    return discoveryCache.endpoints;
  }
  const resp = await withRetry(
    () => axios.get(DeviceFlow.DISCOVERY_URL, {
      headers: { accept: 'application/json', 'user-agent': Header.USER_AGENT },
      ...baseRequestConfig(),
    }),
    log,
    'sign-in discovery',
  );
  assertNotThrottled(resp, 'sign-in discovery');
  const doc = resp.data;
  if (resp.status !== 200 || !doc || typeof doc !== 'object') {
    throw new Error(`Coway sign-in discovery failed: HTTP ${resp.status}`);
  }
  const grants = doc.grant_types_supported;
  if (!Array.isArray(grants) || !grants.includes(DeviceFlow.GRANT_TYPE)) {
    throw new AuthError('Coway sign-in does not offer device authorization right now.');
  }
  const { device_authorization_endpoint: deviceAuthorization, token_endpoint: token } = doc;
  const revocation = typeof doc.revocation_endpoint === 'string' ? doc.revocation_endpoint : undefined;
  if (typeof deviceAuthorization !== 'string' || typeof token !== 'string') {
    throw new AuthError('Coway sign-in discovery is missing its device or token endpoint.');
  }
  // Defense in depth: device codes and tokens only ever go to Coway's sign-in host.
  assertCowayHost(deviceAuthorization, COWAY_AUTH_HOST, 'device authorization endpoint');
  assertCowayHost(token, COWAY_AUTH_HOST, 'token endpoint');
  if (revocation) assertCowayHost(revocation, COWAY_AUTH_HOST, 'revocation endpoint');

  const endpoints = { deviceAuthorization, token, revocation };
  discoveryCache = { fetchedAt: Date.now(), endpoints };
  return endpoints;
}

/** Step 1: ask Coway for a code the user approves on their phone. */
export async function requestDeviceAuthorization(
  endpoints: DeviceFlowEndpoints,
  deviceId: string,
  log: Logger,
): Promise<DeviceAuthorization> {
  const resp = await withRetry(
    () => postForm(endpoints.deviceAuthorization, {
      client_id: DEVICE_FLOW_CLIENT_ID,
      scope: DeviceFlow.SCOPE,
      device_id: deviceId,
      device_name: DeviceFlow.DEVICE_NAME,
    }),
    log,
    'device authorization',
  );
  assertNotThrottled(resp, 'device authorization');
  if (resp.status !== 200) {
    throw new AuthError(`Coway device authorization failed: ${describeError(resp)}`);
  }
  const body = resp.data ?? {};
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri } = body;
  if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verificationUri !== 'string') {
    throw new AuthError(`Coway device authorization returned an incomplete response (body=${redactBody(body)})`);
  }
  // The user opens these on their phone, so they must point at Coway.
  assertCowayHost(verificationUri, COWAY_AUTH_HOST, 'verification page');
  const verificationUriComplete =
    typeof body.verification_uri_complete === 'string' ? body.verification_uri_complete : undefined;
  if (verificationUriComplete) assertCowayHost(verificationUriComplete, COWAY_AUTH_HOST, 'verification page');

  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresIn: positiveNumber(body.expires_in, DEFAULT_CODE_LIFETIME_S),
    interval: Math.max(MIN_POLL_INTERVAL_S, positiveNumber(body.interval, MIN_POLL_INTERVAL_S)),
  };
}

/**
 * Step 3: one poll of the token endpoint. Callers wait `interval` seconds
 * between polls, using the interval each result returns. Not retried
 * internally: the next poll is the retry.
 */
export async function pollForTokens(
  endpoints: DeviceFlowEndpoints,
  deviceCode: string,
  interval: number,
): Promise<PollResult> {
  const resp = await postForm(endpoints.token, {
    grant_type: DeviceFlow.GRANT_TYPE,
    device_code: deviceCode,
    client_id: DEVICE_FLOW_CLIENT_ID,
  });
  assertNotThrottled(resp, 'sign-in approval check');
  if (resp.status === 200) {
    return { status: 'approved', tokens: parseTokens(resp.data) };
  }
  switch (resp.data?.error) {
    case 'authorization_pending': return { status: 'pending', interval };
    case 'slow_down': return { status: 'pending', interval: interval + SLOW_DOWN_STEP_S };
    case 'access_denied': return { status: 'denied' };
    case 'expired_token': return { status: 'expired' };
    default:
      throw new AuthError(`Coway sign-in approval check failed: ${describeError(resp)}`);
  }
}

/**
 * Exchange a refresh token for new tokens. Coway may rotate the refresh token
 * on any refresh, so callers must store the returned one unconditionally.
 */
export async function refreshSessionTokens(
  endpoints: DeviceFlowEndpoints,
  refreshToken: string,
  log: Logger,
): Promise<AuthTokens> {
  const resp = await withRetry(
    () => postForm(endpoints.token, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: DEVICE_FLOW_CLIENT_ID,
    }),
    log,
    'sign-in refresh',
  );
  assertNotThrottled(resp, 'sign-in refresh');
  if (resp.status === 200) {
    return parseTokens(resp.data, refreshToken);
  }
  if (resp.data?.error === 'invalid_grant') {
    throw new ReauthorizationRequiredError(REAUTHORIZE_MESSAGE);
  }
  throw new AuthError(`Coway sign-in refresh failed: ${describeError(resp)}`);
}

/**
 * End the session on Coway's side. Best-effort, per the integration guide:
 * if it fails, the caller still drops its stored tokens and lets them expire.
 */
export async function revokeRefreshToken(
  endpoints: DeviceFlowEndpoints,
  refreshToken: string,
  log: Logger,
): Promise<void> {
  if (!endpoints.revocation) return;
  try {
    const resp = await postForm(endpoints.revocation, {
      token: refreshToken,
      token_type_hint: 'refresh_token',
      client_id: DEVICE_FLOW_CLIENT_ID,
    });
    if (resp.status !== 200) {
      log.debug(`Coway sign-in revocation returned HTTP ${resp.status}; dropping local tokens anyway.`);
    }
  } catch (err) {
    log.debug(`Coway sign-in revocation failed (${err instanceof Error ? err.message : String(err)}); dropping local tokens anyway.`);
  }
}

/**
 * Tokens from the device flow's stored session. There is no unattended way
 * to sign in again, so a dead refresh token surfaces as
 * ReauthorizationRequiredError and clears the stored tokens.
 */
export class DeviceFlowAuth implements AuthProvider {
  readonly canReLogin = false;
  readonly method = 'with your linked Coway account';

  constructor(private readonly store: SessionStore, private readonly log: Logger) {}

  async login(): Promise<AuthTokens> {
    const session = this.store.load();
    if (!session.refreshToken) {
      throw new ReauthorizationRequiredError(
        'No Coway account is linked. Open the plugin settings in the Homebridge UI and link your Coway account.',
      );
    }
    if (session.accessToken && session.accessExpiresAt
      && session.accessExpiresAt - Date.now() > ACCESS_REFRESH_LEAD_MS) {
      return {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        expiresAt: session.accessExpiresAt,
      };
    }
    return this.refresh(session.refreshToken);
  }

  /**
   * The settings page can unlink or relink the account while Homebridge runs,
   * so the session file decides which refresh token is current, not the
   * caller's copy. A refresh only saves or clears tokens while the file still
   * holds the token it started with. Otherwise a stale refresh could restore
   * an unlinked account or erase a newly linked one, and a dead token would be
   * sent to Coway again on every poll.
   */
  async refresh(refreshToken: string): Promise<AuthTokens> {
    const stored = this.store.load();
    if (!stored.refreshToken) {
      throw new ReauthorizationRequiredError(REAUTHORIZE_MESSAGE);
    }
    if (stored.refreshToken !== refreshToken) {
      // Relinked since the caller read its tokens: use the new session.
      return this.login();
    }
    const endpoints = await getEndpoints(this.log);
    let tokens: AuthTokens;
    try {
      tokens = await refreshSessionTokens(endpoints, refreshToken, this.log);
    } catch (err) {
      if (err instanceof ReauthorizationRequiredError) {
        const current = this.store.load().refreshToken;
        if (current === refreshToken) {
          this.store.clearTokens();
        } else if (current) {
          // Relinked while Coway rejected the old token: use the new session.
          return this.login();
        }
      }
      throw err;
    }
    const latest = this.store.load();
    if (latest.refreshToken !== refreshToken) {
      // Unlinked or relinked while this refresh ran: drop its result.
      if (!latest.refreshToken) throw new ReauthorizationRequiredError(REAUTHORIZE_MESSAGE);
      return this.login();
    }
    this.store.saveTokens(tokens);
    return tokens;
  }
}

// --- helpers ---

function postForm(url: string, fields: Record<string, string>): Promise<AxiosResponse> {
  return axios.post(url, new URLSearchParams(fields).toString(), {
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': Header.USER_AGENT,
    },
    ...baseRequestConfig(),
    // These bodies carry device codes and refresh tokens. A 307 or 308 would
    // resend them to wherever it points, so a redirect fails the call instead.
    maxRedirects: 0,
  });
}

// `any` because the token response is Coway's JSON, checked field by field below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseTokens(body: any, previousRefreshToken?: string): AuthTokens {
  const accessToken = body?.access_token;
  const refreshToken = typeof body?.refresh_token === 'string' ? body.refresh_token : previousRefreshToken;
  if (typeof accessToken !== 'string' || !refreshToken) {
    throw new AuthError(`Coway sign-in returned no tokens (body=${redactBody(body)})`);
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + positiveNumber(body.expires_in, DEFAULT_ACCESS_LIFETIME_S) * 1000,
  };
}

function assertNotThrottled(resp: AxiosResponse, context: string): void {
  if (resp.status === 429) {
    throw new RateLimitedError(`Coway rate-limited on ${context}: HTTP 429. Wait at least an hour before retrying.`);
  }
  if (resp.status >= 500) {
    throw new Error(`Coway server error on ${context}: HTTP ${resp.status}`);
  }
}

// Coway's error descriptions can embed internal session details; keep only
// the start, which carries the human-readable reason.
const MAX_ERROR_DESCRIPTION = 120;

function describeError(resp: AxiosResponse): string {
  const error = resp.data?.error;
  if (typeof error !== 'string') {
    return `HTTP ${resp.status} (body=${redactBody(resp.data)})`;
  }
  const description = typeof resp.data?.error_description === 'string'
    ? ` (${resp.data.error_description.slice(0, MAX_ERROR_DESCRIPTION)})`
    : '';
  return `HTTP ${resp.status} ${error}${description}`;
}

function positiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
