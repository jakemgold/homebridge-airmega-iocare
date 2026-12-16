import { Logger } from 'homebridge';
import { AuthProvider } from './auth';
import { CowayDevice, DeviceSnapshot } from './types';
export interface CowayClientOptions {
    auth: AuthProvider;
    log: Logger;
}
export declare class CowayClient {
    private readonly opts;
    private tokens?;
    private countryCode?;
    private places;
    private refreshInFlight?;
    private lastRefreshAt;
    private readonly suppliesCache;
    private rateLimitedUntil;
    private readonly connectionRefused;
    private readonly lastConnection;
    private readonly sensorsRefused;
    private readonly sensorsFailing;
    constructor(opts: CowayClientOptions);
    /** True while polling should stay away from Coway after a rate limit. */
    isRateLimited(): boolean;
    /**
     * Sign in through the configured AuthProvider, then prime the country code
     * and places cache so `listDevices()` can iterate without further
     * auth-related round trips.
     */
    login(): Promise<void>;
    listDevices(): Promise<CowayDevice[]>;
    /**
     * Poll one purifier. /connection first, as Coway's own app does: an offline
     * purifier has no current state, so the other reads are skipped. Online, the
     * snapshot carries control state and the air quality grade from /status,
     * filter life from /supplies (cached, see SUPPLIES_TTL_MS), and, with
     * `withSensors`, particulate readings from /sensor. Pass `withSensors` only
     * for models whose readings are real concentrations (see deviceCodes.ts).
     */
    getDeviceState(device: CowayDevice, opts: {
        withSensors: boolean;
    }): Promise<DeviceSnapshot>;
    /**
     * Send a single Coway control attribute write to the device.
     * `attribute` is a hex-string from `Attribute.*` in deviceCodes.ts; `value`
     * is the value Coway expects for that attribute (almost always a string).
     */
    sendCommand(device: CowayDevice, attribute: string, value: string | number): Promise<void>;
    /**
     * Run `work`, and if Coway answers with a rate limit, pause status polling
     * for RATE_LIMIT_BACKOFF_MS: per Coway's own error message, requests made
     * during the block extend it. Commands still go through, since they're
     * user-initiated; one that hits the limit just extends the pause.
     */
    /**
     * Run a read the poll can do without (filter life, particulate readings).
     * A transient failure anywhere in it, including its token refresh, returns
     * the fallback instead of discarding the control state /status returned.
     * Rate limits and sign-in failures still propagate: they affect every read.
     */
    private optionalRead;
    private watchRateLimit;
    /**
     * Whether Coway's server can reach the purifier. A 401 gets the usual
     * one-shot token refresh; a second 401 (or a 403) means Coway refuses this
     * read for the current sign-in, so the purifier is treated as online from
     * then on rather than failing every poll.
     */
    private fetchOnline;
    private fetchStatus;
    /**
     * Particulate readings. Never fails the poll: on an error the accessory
     * keeps its last known PM values, and the grade from /status still updates.
     */
    private fetchSensors;
    /** Warn on the first sensor failure in a row; later ones go to debug. */
    private noteSensorFailure;
    /**
     * Supplies (filter life), served from a per-device cache with a 30-minute
     * TTL — see SUPPLIES_TTL_MS. Polls between refreshes reuse the cached
     * entries; /status still runs every poll for live state.
     */
    private getSupplies;
    /** Null on a network failure, which shouldn't fail the whole poll. */
    private fetchSupplies;
    private mapDevice;
    private fetchCountryCode;
    private fetchPlaces;
    private fetchPlaceDevices;
    /**
     * The shared pipeline for every authorized JSON call: token freshness
     * check, exponential backoff on 5xx and network errors (429 fails fast to
     * RateLimitedError — see http.ts), a one-shot 401 refresh-and-retry,
     * HTTP-status-to-exception mapping, and Coway's body.error envelope
     * mapping. GET and POST are thin wrappers over this one implementation so
     * their error handling can't drift — it previously did: POST passed
     * body.error envelopes through silently where GET threw.
     *
     * Returns the parsed body when it's a JSON object, undefined otherwise
     * (control-status sometimes responds with no body).
     *
     * `context` labels log and error messages; pass one when the URL embeds a
     * device serial so the serial stays out of shareable logs.
     */
    private authedJsonRequest;
    /**
     * GET a JSON endpoint. Coway's GET endpoints always return a JSON object,
     * so unlike POST, a missing or non-object body is an error here.
     */
    private authedJsonGet;
    /**
     * POST a JSON body. Tolerates an empty response body. Retrying inside the
     * pipeline is safe for control writes: they're idempotent at the value
     * level (setting fan_speed=2 twice is a no-op).
     */
    private authedJsonPost;
    /**
     * Map HTTP status codes to thrown exceptions. Status-based mapping comes
     * before any body parsing so we don't depend on matching Coway's localized
     * message strings to recognize a 401 or 429. `context` is a URL or a
     * descriptive label — callers pass a label when the URL embeds a serial.
     */
    private assertResponseOk;
    /**
     * Coway wraps application-level failures in a body.error envelope, even on
     * HTTP 200. Map the token-related messages to AuthError so the refresh and
     * re-login machinery reacts; anything else is a plain error.
     */
    private assertNoErrorEnvelope;
    private authHeaders;
    private ensureFreshToken;
    /**
     * Refresh the tokens, sharing one in-flight refresh among all concurrent
     * callers. getDeviceState fetches two endpoints in parallel and multiple
     * accessories poll one shared client, so without single-flight every
     * refresh window fired duplicate simultaneous refresh POSTs carrying the
     * SAME refresh token — and Coway rotates refresh tokens on use, so the
     * losing request got INVALID_REFRESH_TOKEN and escalated to a full
     * username+password re-login (and last-writer-wins on this.tokens could
     * store an already-invalidated pair).
     */
    private forceRefresh;
    private doRefresh;
    /**
     * Decide whether a request that got a 401 is worth one retry. If another
     * request already replaced the token it used, retry with the new one. If
     * this client refreshed recently, the 401 is a refusal, not an expired
     * token: report it instead of refreshing again (see MIN_401_REFRESH_GAP_MS).
     * Otherwise refresh, then retry.
     */
    private recoverFrom401;
}
