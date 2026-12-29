import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { Logger } from 'homebridge';

import {
  AuthProvider, AuthTokens, AuthError, RATE_LIMIT_BACKOFF_MS, RateLimitedError,
} from './auth';
import {
  Attribute, CATEGORY_NAME, Endpoint, ErrorMessage, Header,
  LightMode, ModeValue, Parameter, PowerValue, SensorKey, StatusKey,
} from './endpoints';
import { baseRequestConfig, withRetry } from './http';
import { CowayDevice, DeviceSnapshot, DeviceState } from './types';
import { redactBody } from './redact';

export interface CowayClientOptions {
  auth: AuthProvider;
  log: Logger;
}

// Coway returns place rows with at least these fields. Other fields exist but
// we don't depend on them.
interface CowayPlaceRow {
  placeId: number | string;
  placeName?: string;
  deviceCnt: number;
  region?: string;       // e.g. 'NUS', 'EUR', 'GBR'
}

interface JsonRequestOptions {
  params?: Record<string, unknown>;
  context?: string;   // log label; defaults to the URL
  attempts?: number;
  region?: string;    // defaults to Header.DEFAULT_REGION
}

// The /places/{id}/devices response items, with the fields we care about.
// Verified against a live 400S response — see Phase 1 task 1 notes in HANDOFF.md.
interface CowayDeviceRow {
  deviceSerial: string;
  dvcNick: string;
  modelCode: string;     // e.g. '02EUZ'
  productModel: string;  // e.g. 'AP-2015E'
  placeId: number | string;
  categoryName: string;  // e.g. '청정기' for purifiers
  categoryCode?: string;
}

// Refresh proactively when the token has under 5 minutes of life left,
// matching cowayaio's behavior.
const REFRESH_LEAD_MS = 5 * 60 * 1000;

// Filter life changes on a scale of days; fetching /supplies on every poll
// doubled the plugin's steady-state request volume against a rate-limit-
// sensitive API. Cache per device and refetch on this cadence instead. Error
// results are cached too — a persistent supplies outage should not revert to
// per-poll hammering.
const SUPPLIES_TTL_MS = 30 * 60 * 1000;

// One try per purifier read: Coway asks integrations never to read a purifier
// more than once a minute, so a failed read waits for the next poll instead
// of retrying within seconds. Sign-in, discovery, and commands keep the
// retries in http.ts.
const POLL_READ_ATTEMPTS = 1;

// A 401 right after a token refresh means Coway refuses the request itself
// (a missing permission, for example), and a new token can't fix that. So a
// 401 triggers a refresh at most this often; otherwise every poll would
// refresh at Coway's sign-in server.
const MIN_401_REFRESH_GAP_MS = 10 * 60 * 1000;

export class CowayClient {
  private tokens?: AuthTokens;
  private countryCode?: string;
  private places: CowayPlaceRow[] = [];
  // In-flight token refresh, shared by every concurrent caller — see forceRefresh.
  private refreshInFlight?: Promise<void>;
  // When this client last refreshed its tokens (epoch ms); 0 if never.
  private lastRefreshAt = 0;
  private readonly suppliesCache = new Map<string, { fetchedAt: number; entries: SuppliesEntry[] }>();
  // Epoch ms until which status polling stays paused after Coway rate-limited
  // the account. Rate limits are account-wide, so one pause covers every
  // purifier sharing this client.
  private rateLimitedUntil = 0;
  // Purifiers whose /connection reads Coway refused even with a fresh token.
  // They're treated as always online, as before the plugin checked.
  private readonly connectionRefused = new Set<string>();
  // Each purifier's last confirmed /connection answer, kept for a response
  // that can't be read.
  private readonly lastConnection = new Map<string, boolean>();
  // Purifiers whose /sensor reads Coway refused. Coway lets some sign-ins
  // read /status but not /sensor, so stop asking until the next restart.
  private readonly sensorsRefused = new Set<string>();
  // Purifiers whose last /sensor read failed, so a lasting outage warns once
  // instead of on every poll.
  private readonly sensorsFailing = new Set<string>();

  constructor(private readonly opts: CowayClientOptions) {}

  /** True while polling should stay away from Coway after a rate limit. */
  isRateLimited(): boolean {
    return Date.now() < this.rateLimitedUntil;
  }

  /**
   * Sign in through the configured AuthProvider, then prime the country code
   * and places cache so `listDevices()` can iterate without further
   * auth-related round trips.
   */
  async login(): Promise<void> {
    this.tokens = await this.opts.auth.login();
    this.opts.log.info('Logged in to Coway IoCare+ with your linked Coway account.');

    this.countryCode = await this.fetchCountryCode();
    this.places = await this.fetchPlaces();
    this.opts.log.debug(
      `Coway: countryCode=${this.countryCode}, places=${this.places.length}`,
    );
  }

  async listDevices(): Promise<CowayDevice[]> {
    if (!this.tokens || !this.countryCode) {
      throw new Error('CowayClient.listDevices() called before login()');
    }
    const result: CowayDevice[] = [];
    for (const place of this.places) {
      // We used to skip any place whose `deviceCnt` was 0, mirroring cowayaio.
      // But Coway reports deviceCnt=0 for some accounts that nonetheless own a
      // controllable purifier — shared/guest devices, or simply a stale count
      // (issue #6). deviceCnt is advisory only now: we always fetch the place's
      // device list and let the actual rows decide. This is discovery-only, so
      // the extra fetch per empty place costs one request at startup.
      const region = regionOf(place);
      const rows = await this.fetchPlaceDevices(place.placeId, region);
      this.opts.log.debug(
        `Coway: place ${place.placeId} (${place.placeName ?? 'unnamed'}) ` +
        `region=${region}, reports deviceCnt=${place.deviceCnt ?? 'n/a'}, device list returned ${rows.length} row(s).`,
      );
      for (const row of rows) {
        if (row.categoryName !== CATEGORY_NAME) {
          this.opts.log.debug(
            `Coway: skipping non-purifier device ${row.dvcNick} ` +
            `(categoryName=${row.categoryName}, categoryCode=${row.categoryCode ?? 'n/a'}).`,
          );
          continue;
        }
        result.push(this.mapDevice(row, region));
      }
    }
    this.opts.log.info(`Coway: discovered ${result.length} purifier(s).`);
    return result;
  }

  /**
   * Poll one purifier. /connection first, as Coway's own app does: an offline
   * purifier has no current state, so the other reads are skipped. Online, the
   * snapshot carries control state and the air quality grade from /status,
   * filter life from /supplies (cached, see SUPPLIES_TTL_MS), and, with
   * `withSensors`, particulate readings from /sensor. Pass `withSensors` only
   * for models whose readings are real concentrations (see deviceCodes.ts).
   */
  async getDeviceState(device: CowayDevice, opts: { withSensors: boolean }): Promise<DeviceSnapshot> {
    if (!this.tokens) {
      throw new Error('CowayClient.getDeviceState() called before login()');
    }
    return this.watchRateLimit(async () => {
      if (!await this.fetchOnline(device)) {
        return { online: false };
      }
      // Settle both, so a rate limit from either one starts the account-wide
      // pause even when the other failed first.
      const [statusResult, suppliesResult] = await Promise.allSettled([
        this.fetchStatus(device),
        this.optionalRead(() => this.getSupplies(device), [], `supplies for ${device.name}`),
      ]);
      for (const r of [statusResult, suppliesResult]) {
        if (r.status === 'rejected' && r.reason instanceof RateLimitedError) throw r.reason;
      }
      if (statusResult.status === 'rejected') throw statusResult.reason;
      if (suppliesResult.status === 'rejected') throw suppliesResult.reason;
      const status = statusResult.value;
      const supplies = suppliesResult.value;
      // After /status, so a token refresh it needed is already done.
      const sensors = opts.withSensors
        ? await this.optionalRead(() => this.fetchSensors(device), {}, `sensor readings for ${device.name}`)
        : {};
      return {
        online: true,
        state: assembleDeviceState(status, sensors, supplies, this.opts.log),
        particulateRefused: this.sensorsRefused.has(device.deviceId),
      };
    });
  }

  /**
   * Send a single Coway control attribute write to the device.
   * `attribute` is a hex-string from `Attribute.*` in deviceCodes.ts; `value`
   * is the value Coway expects for that attribute (almost always a string).
   */
  async sendCommand(
    device: CowayDevice,
    attribute: string,
    value: string | number,
  ): Promise<void> {
    if (!this.tokens) {
      throw new Error('CowayClient.sendCommand() called before login()');
    }
    const url = `${Endpoint.BASE_URI}${Endpoint.PLACES}/${device.placeId}/devices/${device.deviceId}/control-status`;
    const payload = {
      attributes: { [attribute]: String(value) },
      isMultiControl: false,
      refreshFlag: false,
    };
    // Pass a context label instead of the URL: the control-status URL embeds
    // the device serial, and retry/error messages surface in warn-level logs
    // that users paste into GitHub issues. redact.ts strips serials from
    // logged bodies; the label keeps them out of logged URLs too.
    const body = await this.watchRateLimit(
      () => this.authedJsonPost(url, payload, { context: `control-status for ${device.name}`, region: device.region }),
    );
    // control-status uses a `header.error_code` envelope for app-level failures
    // (e.g. device offline). HTTP-level failures are already mapped to thrown
    // errors inside authedJsonPost.
    if (body && typeof body === 'object' && body.header?.error_code) {
      throw new Error(
        `Coway command failed (${attribute}=${value}): ` +
        `${body.header.error_code} ${body.header.error_text ?? ''}`.trim(),
      );
    }
    this.opts.log.debug(`Coway: ${device.name} command sent (${attribute}=${value})`);
  }

  // --- internals ---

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
  private async optionalRead<T>(work: () => Promise<T>, fallback: T, context: string): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof RateLimitedError || err instanceof AuthError) throw err;
      this.opts.log.debug(`Coway ${context}: ${err instanceof Error ? err.message : String(err)}; skipped this poll.`);
      return fallback;
    }
  }

  private async watchRateLimit<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof RateLimitedError) {
        const alreadyPaused = this.isRateLimited();
        this.rateLimitedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
        if (!alreadyPaused) {
          this.opts.log.warn(
            `Coway is rate-limiting this account; pausing status updates for ` +
            `${RATE_LIMIT_BACKOFF_MS / 60000} minutes.`,
          );
        }
      }
      throw err;
    }
  }

  /**
   * Whether Coway's server can reach the purifier. A 401 gets the usual
   * one-shot token refresh; a second 401 (or a 403) means Coway refuses this
   * read for the current sign-in, so the purifier is treated as online from
   * then on rather than failing every poll.
   */
  private async fetchOnline(device: CowayDevice): Promise<boolean> {
    if (this.connectionRefused.has(device.deviceId)) return true;
    const context = `connection status for ${device.name}`;
    await this.ensureFreshToken();
    const doFetch = (): Promise<AxiosResponse> => withRetry(
      () => axios.get(`${Endpoint.BASE_URI}${Endpoint.DEVICES}/${device.deviceId}/connection`, {
        headers: this.authHeaders(device.region),
        ...baseRequestConfig(),
      }),
      this.opts.log,
      context,
      POLL_READ_ATTEMPTS,
    );
    const usedToken = this.tokens?.accessToken;
    let resp = await doFetch();
    if (resp.status === 401 && await this.recoverFrom401(usedToken)) {
      resp = await doFetch();
    }
    if (resp.status === 401 || resp.status === 403) {
      this.connectionRefused.add(device.deviceId);
      this.opts.log.info(
        `Coway does not share connection status for ${device.name} with this sign-in; ` +
        'the plugin cannot tell when it goes offline.',
      );
      return true;
    }
    this.assertResponseOk(resp, context);
    const connected = resp.data?.data?.isConnection;
    if (typeof connected !== 'boolean') {
      // A response we can't read changes nothing: keep the last confirmed
      // state, or online if there is none yet.
      const last = this.lastConnection.get(device.deviceId) ?? true;
      this.opts.log.debug(
        `Coway ${context}: no isConnection flag (body=${redactBody(resp.data)}); ` +
        `keeping the last known state (${last ? 'online' : 'offline'}).`,
      );
      return last;
    }
    this.lastConnection.set(device.deviceId, connected);
    return connected;
  }

  private async fetchStatus(device: CowayDevice): Promise<AnyObj> {
    const context = `status for ${device.name}`;
    const body = await this.authedJsonGet(
      `${Endpoint.BASE_URI}${Endpoint.DEVICES}/${device.deviceId}/status`,
      { context, attempts: POLL_READ_ATTEMPTS, region: device.region },
    );
    const attributes = body?.data?.statusInfo?.attributes;
    // A missing or empty block would otherwise fall through to an
    // all-defaults state (power off, manual, speed 1) that pushUpdates would
    // present as real. Fail the poll instead: the accessory keeps the last
    // known state, and the logs say why.
    if (!attributes || typeof attributes !== 'object' || Object.keys(attributes).length === 0) {
      throw new Error(`Coway ${context} has no statusInfo attributes (body=${redactBody(body)})`);
    }
    // Power and mode drive the tile. Without them, the defaults would show
    // as real state, so fail the poll the same way.
    if (attributes[Attribute.POWER] === undefined || attributes[Attribute.MODE] === undefined) {
      throw new Error(`Coway ${context} is missing power or mode (body=${redactBody(body)})`);
    }
    return attributes as AnyObj;
  }

  /**
   * Particulate readings. Never fails the poll: on an error the accessory
   * keeps its last known PM values, and the grade from /status still updates.
   */
  private async fetchSensors(device: CowayDevice): Promise<AnyObj> {
    if (this.sensorsRefused.has(device.deviceId)) return {};
    const context = `sensor readings for ${device.name}`;
    await this.ensureFreshToken();
    const doFetch = async (): Promise<AxiosResponse | null> => {
      try {
        return await withRetry(
          () => axios.get(`${Endpoint.BASE_URI}${Endpoint.DEVICES}/${device.deviceId}/sensor`, {
            headers: this.authHeaders(device.region),
            ...baseRequestConfig(),
          }),
          this.opts.log,
          context,
          POLL_READ_ATTEMPTS,
        );
      } catch (err) {
        // Network failure: same as an error response.
        this.noteSensorFailure(device, context, err instanceof Error ? err.message : String(err));
        return null;
      }
    };
    const usedToken = this.tokens?.accessToken;
    let resp = await doFetch();
    // The usual one-shot refresh first: only a 401 with a fresh token means
    // Coway refuses this read for the sign-in.
    if (resp?.status === 401 && await this.recoverFrom401(usedToken)) {
      resp = await doFetch();
    }
    if (!resp) return {};
    if (resp.status === 401 || resp.status === 403) {
      this.sensorsRefused.add(device.deviceId);
      this.opts.log.info(
        `Coway does not share particulate readings for ${device.name} with this sign-in; ` +
        'showing its air quality grade only.',
      );
      return {};
    }
    if (resp.status === 429) {
      // Rate limits are account-wide: surface the typed error like every other call.
      this.assertResponseOk(resp, context);
    }
    const attributes = resp.data?.data?.sensorInfo?.attributes;
    if (resp.status < 200 || resp.status >= 300 || !attributes || typeof attributes !== 'object') {
      const detail = resp.status >= 200 && resp.status < 300 ? 'no sensorInfo attributes' : `HTTP ${resp.status}`;
      this.noteSensorFailure(device, context, detail);
      return {};
    }
    this.sensorsFailing.delete(device.deviceId);
    return attributes as AnyObj;
  }

  /** Warn on the first sensor failure in a row; later ones go to debug. */
  private noteSensorFailure(device: CowayDevice, context: string, detail: string): void {
    const first = !this.sensorsFailing.has(device.deviceId);
    this.sensorsFailing.add(device.deviceId);
    const message = `Coway ${context}: ${detail}; keeping last known particulate readings.`;
    if (first) this.opts.log.warn(message); else this.opts.log.debug(message);
  }

  /**
   * Supplies (filter life), served from a per-device cache with a 30-minute
   * TTL — see SUPPLIES_TTL_MS. Polls between refreshes reuse the cached
   * entries; /status still runs every poll for live state.
   */
  private async getSupplies(device: CowayDevice): Promise<SuppliesEntry[]> {
    const cached = this.suppliesCache.get(device.deviceId);
    if (cached && Date.now() - cached.fetchedAt < SUPPLIES_TTL_MS) {
      return cached.entries;
    }
    const entries = await this.fetchSupplies(device);
    if (entries === null) {
      // Network failure: reuse what we have, and try again next poll.
      return cached?.entries ?? [];
    }
    this.suppliesCache.set(device.deviceId, { fetchedAt: Date.now(), entries });
    return entries;
  }

  /** Null on a network failure, which shouldn't fail the whole poll. */
  private async fetchSupplies(device: CowayDevice): Promise<SuppliesEntry[] | null> {
    const url = `${Endpoint.BASE_URI}${Endpoint.PLACES}/${device.placeId}/devices/${device.deviceId}/supplies`;
    const context = `supplies for ${device.name}`;
    await this.ensureFreshToken();
    const doFetch = (): Promise<AxiosResponse> => withRetry(
      () => axios.get(url, {
        headers: {
          'region': device.region,
          'accept': 'application/json, text/plain, */*',
          'authorization': `Bearer ${this.tokens!.accessToken}`,
          'accept-language': Header.COWAY_LANGUAGE,
          'user-agent': Header.USER_AGENT,
        },
        params: {
          membershipYn: 'N',
          membershipType: '',
          langCd: Header.ACCEPT_LANG,
        },
        ...baseRequestConfig(),
      }),
      this.opts.log,
      context,
      POLL_READ_ATTEMPTS,
    );
    const fetchOrNull = async (): Promise<AxiosResponse | null> => {
      try {
        return await doFetch();
      } catch (err) {
        this.opts.log.debug(
          `Coway ${context}: ${err instanceof Error ? err.message : String(err)}; keeping last known filter state.`,
        );
        return null;
      }
    };
    const usedToken = this.tokens?.accessToken;
    let resp = await fetchOrNull();
    // Same one-shot refresh-and-retry as authedJsonRequest: don't let a
    // server-side token revocation silently blank the filter data.
    if (resp?.status === 401 && await this.recoverFrom401(usedToken)) {
      resp = await fetchOrNull();
    }
    if (!resp) return null;
    if (resp.status === 429) {
      // Rate limiting is account-wide, not endpoint-specific: surface the
      // typed error instead of degrading quietly.
      this.assertResponseOk(resp, context);
    }
    if (resp.status < 200 || resp.status >= 300) {
      // Filter life is the least critical part of a poll and changes over
      // days: degrade to the sensor-derived fallback (and HomeKit's last
      // known values) rather than failing the whole poll — but say so.
      // Silently coercing errors to an empty list hid real outages before.
      this.opts.log.warn(`Coway ${context}: HTTP ${resp.status}; keeping last known filter state.`);
      return [];
    }
    const list = resp.data?.data?.suppliesList;
    return Array.isArray(list) ? (list as SuppliesEntry[]) : [];
  }

  private mapDevice(row: CowayDeviceRow, region: string): CowayDevice {
    return {
      deviceId: row.deviceSerial,
      name: row.dvcNick,
      // The user-visible "model" is the friendly nickname Coway sets per device
      // family (e.g. 'Airmega 400S'); the actual product code (AP-2015E) and
      // the API's modelCode (02EUZ) are exposed separately for downstream use.
      model: row.dvcNick,
      modelCode: row.modelCode,
      productModel: row.productModel,
      placeId: row.placeId,
      region,
      serial: row.deviceSerial,
    };
  }

  private async fetchCountryCode(): Promise<string> {
    const url = `${Endpoint.BASE_URI}${Endpoint.USER_INFO}`;
    const body = await this.authedJsonGet(url);
    const code = body?.data?.memberInfo?.countryCode;
    if (!code || typeof code !== 'string') {
      throw new Error(`Coway /com/my-info returned no countryCode (body=${redactBody(body)})`);
    }
    return code;
  }

  private async fetchPlaces(): Promise<CowayPlaceRow[]> {
    const url = `${Endpoint.BASE_URI}${Endpoint.PLACES}`;
    const body = await this.authedJsonGet(url, {
      params: {
        countryCode: this.countryCode,
        langCd: Header.ACCEPT_LANG,
        pageIndex: '1',
        pageSize: '20',
        timezoneId: Parameter.TIMEZONE,
      },
    });
    const places = body?.data?.content;
    if (!Array.isArray(places)) {
      throw new Error(`Coway /com/places returned no content (body=${redactBody(body)})`);
    }
    return places as CowayPlaceRow[];
  }

  private async fetchPlaceDevices(placeId: number | string, region: string): Promise<CowayDeviceRow[]> {
    const url = `${Endpoint.BASE_URI}${Endpoint.PLACES}/${placeId}/devices`;
    const body = await this.authedJsonGet(url, {
      params: { pageIndex: '0', pageSize: '100' },
      region,
    });
    const devices = body?.data?.content;
    // Throw on a malformed shape rather than coercing to an empty list, the
    // same way fetchPlaces does. The downstream consumer is destructive: a
    // devices list that comes back empty because of an envelope change would
    // make platform.ts unregister the user's cached accessories, taking their
    // room assignments and automations with it.
    if (!Array.isArray(devices)) {
      throw new Error(
        `Coway /com/places/${placeId}/devices returned no content (body=${redactBody(body)})`,
      );
    }
    const rows = devices as CowayDeviceRow[];
    // Diagnostic dump of the raw rows so accounts where discovery comes up empty
    // can show us exactly what Coway returns (issue #6). Serials, place names,
    // and other sensitive keys are stripped by redactBody before logging.
    this.opts.log.debug(
      `Coway: /places/${placeId}/devices raw rows: ${redactBody(rows, 4000)}`,
    );
    return rows;
  }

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
  // `any` because Coway's response envelopes differ per endpoint and carry no
  // schema; callers destructure what they need behind optional chaining.
  private async authedJsonRequest(
    method: 'get' | 'post',
    url: string,
    opts: JsonRequestOptions & { payload?: unknown } = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    const context = opts.context ?? url;
    await this.ensureFreshToken();
    const buildCfg = (): AxiosRequestConfig => ({
      headers: this.authHeaders(opts.region),
      params: opts.params,
      ...baseRequestConfig(),
    });
    const doRequest = (): Promise<AxiosResponse> => withRetry(
      () => (method === 'get'
        ? axios.get(url, buildCfg())
        : axios.post(url, opts.payload, buildCfg())),
      this.opts.log,
      context,
      opts.attempts,
    );
    const usedToken = this.tokens?.accessToken;
    let resp = await doRequest();
    if (resp.status === 401 && await this.recoverFrom401(usedToken)) {
      resp = await doRequest();
    }
    this.assertResponseOk(resp, context);
    const body = resp.data;
    if (!body || typeof body !== 'object') {
      return undefined;
    }
    this.assertNoErrorEnvelope(body, context);
    return body;
  }

  /**
   * GET a JSON endpoint. Coway's GET endpoints always return a JSON object,
   * so unlike POST, a missing or non-object body is an error here.
   */
  // `any` for the same reason as authedJsonRequest.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async authedJsonGet(url: string, opts: JsonRequestOptions = {}): Promise<any> {
    const context = opts.context ?? url;
    const body = await this.authedJsonRequest('get', url, opts);
    if (body === undefined) {
      throw new Error(`Coway returned non-JSON for ${context}`);
    }
    return body;
  }

  /**
   * POST a JSON body. Tolerates an empty response body. Retrying inside the
   * pipeline is safe for control writes: they're idempotent at the value
   * level (setting fan_speed=2 twice is a no-op).
   */
  // `any` for the same reason as authedJsonRequest.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async authedJsonPost(url: string, payload: unknown, opts: JsonRequestOptions = {}): Promise<any> {
    return this.authedJsonRequest('post', url, { ...opts, payload });
  }

  /**
   * Map HTTP status codes to thrown exceptions. Status-based mapping comes
   * before any body parsing so we don't depend on matching Coway's localized
   * message strings to recognize a 401 or 429. `context` is a URL or a
   * descriptive label — callers pass a label when the URL embeds a serial.
   */
  private assertResponseOk(resp: AxiosResponse, context: string): void {
    if (resp.status === 401) {
      throw new AuthError(`Coway auth error on ${context}: HTTP 401`);
    }
    if (resp.status === 429) {
      throw new RateLimitedError(
        `Coway rate-limited on ${context}: HTTP 429. Wait at least an hour before retrying.`,
      );
    }
    if (resp.status >= 500) {
      throw new Error(`Coway server error on ${context}: HTTP ${resp.status}`);
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Coway unexpected status on ${context}: HTTP ${resp.status}`);
    }
  }

  /**
   * Coway wraps application-level failures in a body.error envelope, even on
   * HTTP 200. Map the token-related messages to AuthError so the refresh and
   * sign-in handling can react; anything else is a plain error.
   */
  private assertNoErrorEnvelope(body: AnyObj, context: string): void {
    if (!body.error) {
      return;
    }
    const message = body.error?.message ?? redactBody(body.error);
    if (message === ErrorMessage.INVALID_REFRESH_TOKEN || message === ErrorMessage.BAD_TOKEN) {
      throw new AuthError(`Coway auth error on ${context}: ${message}`);
    }
    throw new Error(`Coway error on ${context}: ${message}`);
  }

  private authHeaders(region: string = Header.DEFAULT_REGION): Record<string, string> {
    if (!this.tokens?.accessToken) {
      throw new Error('CowayClient: missing access token');
    }
    return {
      'region': region,
      'content-type': Header.CONTENT_JSON,
      'accept': '*/*',
      'authorization': `Bearer ${this.tokens.accessToken}`,
      'accept-language': Header.COWAY_LANGUAGE,
      'user-agent': Header.USER_AGENT,
    };
  }

  private async ensureFreshToken(): Promise<void> {
    if (!this.tokens) {
      throw new Error('CowayClient: not logged in');
    }
    if (this.tokens.expiresAt - Date.now() <= REFRESH_LEAD_MS) {
      await this.forceRefresh();
    }
  }

  /**
   * Refresh the tokens, sharing one in-flight refresh among all concurrent
   * callers. getDeviceState fetches two endpoints in parallel and multiple
   * accessories poll one shared client, so without single-flight every
   * refresh window fired duplicate simultaneous refresh POSTs carrying the
   * SAME refresh token. Coway can rotate the refresh token on use, so the
   * losing request could be rejected, or store an already-invalidated pair.
   */
  private forceRefresh(): Promise<void> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.doRefresh().finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    return this.refreshInFlight;
  }

  private async doRefresh(): Promise<void> {
    if (!this.tokens?.refreshToken) {
      throw new Error('CowayClient: cannot refresh without a refresh token');
    }
    this.opts.log.debug('Coway: refreshing access token');
    this.tokens = await this.opts.auth.refresh(this.tokens.refreshToken);
    this.lastRefreshAt = Date.now();
  }

  /**
   * Decide whether a request that got a 401 is worth one retry. If another
   * request already replaced the token it used, retry with the new one. If
   * this client refreshed recently, the 401 is a refusal, not an expired
   * token: report it instead of refreshing again (see MIN_401_REFRESH_GAP_MS).
   * Otherwise refresh, then retry.
   */
  private async recoverFrom401(usedToken: string | undefined): Promise<boolean> {
    if (this.tokens?.accessToken !== usedToken) return true;
    if (!this.refreshInFlight && Date.now() - this.lastRefreshAt < MIN_401_REFRESH_GAP_MS) return false;
    await this.forceRefresh();
    return true;
  }
}

// --- State-assembly helpers (module-private) ---

// `any` because these model Coway's JSON responses, whose shape is Coway's
// to change without notice. Every read goes through optional chaining.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

function regionOf(place: CowayPlaceRow): string {
  return typeof place.region === 'string' && /^[A-Za-z]+$/.test(place.region) ? place.region : Header.DEFAULT_REGION;
}

interface SuppliesEntry {
  supplyNm?: string;
  filterRemain?: number;
  replaceCycle?: number;
}

// The status block reports the mode register numerically; compare via
// String() against the shared command-value table so read and write can't
// disagree about what each register value means.
function modeFromRegister(value: unknown): DeviceState['mode'] {
  switch (String(value)) {
    case ModeValue.AUTO: return 'auto';
    case ModeValue.NIGHT: return 'night';
    case ModeValue.RAPID: return 'rapid';
    case ModeValue.ECO: return 'eco';
    default: return 'manual';
  }
}

// Coway's four grades onto HomeKit's five levels, keeping both endpoints
// reachable and skipping HomeKit "Good". The old 1:1 mapping ran one notch
// optimistic everywhere — Coway "Unhealthy" rendered as "Fair" and "Poor"
// was unreachable, so worst-case automations could never fire. See the
// AirQualityLevel comment in types.ts for the full rationale.
function aqLevelFromGrade(grade: unknown): DeviceState['airQuality'] {
  switch (grade) {
    case 1: return 1; // Coway "Good" (its cleanest grade) → Excellent
    case 2: return 3; // Coway "Moderate" → Fair
    case 3: return 4; // Coway "Unhealthy" → Inferior
    case 4: return 5; // Coway "Very Unhealthy" → Poor
    default:
      // 0 = HomeKit "Unknown". Don't default to Excellent on missing data —
      // that lies about state in exactly the way the filter-default fix avoids.
      return 0;
  }
}

// Prefer the PM10 grade, as the IoCare app does, and fall back to the PM2.5
// grade on models that report only that one. 0 or a missing key means no grade.
function gradeFromStatus(status: AnyObj): number | undefined {
  for (const key of [StatusKey.PM10_GRADE, StatusKey.PM25_GRADE]) {
    const grade = Number(status[key]);
    if (Number.isInteger(grade) && grade >= 1 && grade <= 4) return grade;
  }
  return undefined;
}

function clampFanSpeed(v: unknown): DeviceState['fanSpeed'] {
  const n = Number(v);
  if (Number.isFinite(n) && n >= 1 && n <= 6) return Math.trunc(n) as DeviceState['fanSpeed'];
  return 1;
}

function pickNumber(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    // Number(null) and Number('') are both 0 — an absent reading must stay
    // undefined, not read as a legitimate zero. A synthesized 0 here becomes
    // "pristine air" for PM values and a fake 100% for the sensor-derived
    // filter percentage.
    if (v == null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function assembleDeviceState(
  status: AnyObj,
  sensors: AnyObj,
  supplies: SuppliesEntry[],
  log: Logger,
): DeviceState {
  const power = String(status[Attribute.POWER]) === PowerValue.ON;
  const mode = modeFromRegister(status[Attribute.MODE]);
  const fanSpeed = clampFanSpeed(status[Attribute.FAN_SPEED]);
  // 400S-family binary light semantics; models with the inverted multi-mode
  // register (250S/IconS) don't expose the switch — see LIGHT_SWITCH_MODELS.
  const lightOn = String(status[Attribute.LIGHT]) === LightMode.ON;
  const timerMinutesRemaining = pickNumber(status[Attribute.TIMER]);

  // Filter percentages: prefer the /supplies endpoint (canonical), fall back to
  // a sensor-derived "100 - usedPct" if Coway hasn't populated supplies yet
  // (the 250S endpoint is still under development per cowayaio comments).
  //
  // Row matching: 'Pre-Filter' is the literal the live API returns (cowayaio
  // matches the same string). The Max2 row is matched positively on its name
  // when possible, with "any other row" as the fallback — the fallback
  // reproduces the reference behavior exactly, while the positive match
  // protects against a localized pre-filter name or an extra supply row
  // cross-labeling the two filters.
  const preFilterEntry = supplies.find(s => s.supplyNm === 'Pre-Filter');
  const max2Entry = supplies.find(s => /max2/i.test(s.supplyNm ?? ''))
    ?? supplies.find(s => s !== preFilterEntry);
  if (supplies.length > 0 && !preFilterEntry) {
    // A populated list with no recognizable pre-filter row means Coway is
    // returning names we don't know (likely localized). Log them — filter
    // display names aren't sensitive — so an affected user's debug log hands
    // us the exact strings to match.
    log.debug(
      'Coway: no \'Pre-Filter\' row among supplies names: ' +
      supplies.map(s => JSON.stringify(s.supplyNm ?? '?')).join(', '),
    );
  }

  const preFilterPct = preFilterEntry?.filterRemain
    ?? sensorDerivedFilterPct(sensors, SensorKey.PRE_FILTER_USED_PCT);
  const max2FilterPct = max2Entry?.filterRemain
    ?? sensorDerivedFilterPct(sensors, SensorKey.MAX2_FILTER_USED_PCT);

  const pm25 = pickNumber(sensors[SensorKey.PM25], sensors[SensorKey.PM25_IDX]);
  const pm10 = pickNumber(sensors[SensorKey.PM10], sensors[SensorKey.PM10_IDX]);
  const airQuality = aqLevelFromGrade(gradeFromStatus(status));

  return {
    power,
    mode,
    fanSpeed,
    lightOn,
    airQuality,
    pm25,
    pm10,
    preFilterPct,
    max2FilterPct,
    timerMinutesRemaining,
  };
}

function sensorDerivedFilterPct(sensors: AnyObj, key: string): number | undefined {
  const used = pickNumber(sensors[key]);
  if (used === undefined) return undefined;
  return Math.max(0, Math.min(100, 100 - used));
}
