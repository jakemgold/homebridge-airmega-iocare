import {
  API, DynamicPlatformPlugin, Logger, PlatformAccessory,
  PlatformConfig, Service, Characteristic,
} from 'homebridge';

import path from 'path';

import { PLATFORM_NAME, PLUGIN_NAME, DEFAULT_POLL_SECONDS, MAX_POLL_SECONDS, MIN_POLL_SECONDS } from './settings';
import { AuthError, AuthProvider, PasswordAuth, RATE_LIMIT_BACKOFF_MS, RateLimitedError } from './api/auth';
import { CowayClient } from './api/cowayClient';
import {
  DeviceFlowAuth, MAX_LINK_POLL_INTERVAL_S, PollResult, ReauthorizationRequiredError, deviceFlowAvailable,
  getEndpoints, pollForTokens, requestDeviceAuthorization,
} from './api/deviceFlow';
import { SessionStore } from './api/sessionStore';
import { AirPurifierAccessory } from './accessories/airPurifier';

// Discovery retry backoff: start at the polling interval (never retry tighter
// than it), double up to a 15-minute cap. A RateLimitedError waits the full
// RATE_LIMIT_BACKOFF_MS instead.
const DISCOVERY_RETRY_MAX_MS = 15 * 60 * 1000;

export interface AirmegaConfig extends PlatformConfig {
  // Optional once a Coway account is linked through the device flow.
  username?: string;
  password?: string;
  skipPasswordChange?: boolean;
  pollingInterval?: number;
  exposeLight?: boolean;
}

export class AirmegaPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // Cached accessories restored from disk by Homebridge on launch.
  public readonly accessories: PlatformAccessory[] = [];

  // Assigned conditionally in the constructor; only accessed via discoverDevices
  // and from accessories created therein, so by construction it's never read
  // before assignment.
  public readonly client!: CowayClient;
  private readonly pollingInterval: number;
  private readonly configured: boolean;

  // Devices already wired to an AirPurifierAccessory, by UUID. Guards against
  // double-wiring (double polling loops, doubled command handlers) when
  // discovery retries after a partial failure or Coway returns the same
  // device under two places.
  private readonly wired = new Set<string>();
  private discoveryRetryMs = 0; // set in the constructor from pollingInterval
  private readonly sessionStore: SessionStore;
  // No linked account and no password: show a device-flow code in the log at start-up.
  private needsLink = false;

  constructor(
    public readonly log: Logger,
    public readonly config: AirmegaConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    // Coway's IoT team asks integrations never to poll a purifier more than
    // once a minute. The schema enforces that minimum, but config.json is
    // hand-edited too, so clamp in code as well. Coerce through Number so a
    // hand-edited string like "abc" produces NaN, which we then replace with
    // the default — otherwise NaN * 1000 = NaN, and setInterval(fn, NaN)
    // coerces to ~1ms and hammers Coway.
    const rawPoll = Number(config?.pollingInterval);
    const pollSeconds = Number.isFinite(rawPoll)
      ? Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, rawPoll))
      : DEFAULT_POLL_SECONDS;
    if (Number.isFinite(rawPoll) && rawPoll < MIN_POLL_SECONDS) {
      this.log.warn(
        `pollingInterval ${rawPoll} is below Coway's limit of one poll per minute; using ${MIN_POLL_SECONDS} seconds.`,
      );
    } else if (Number.isFinite(rawPoll) && rawPoll > MAX_POLL_SECONDS) {
      this.log.warn(`pollingInterval ${rawPoll} is above the maximum; using ${MAX_POLL_SECONDS} seconds.`);
    }
    this.pollingInterval = pollSeconds * 1000;
    this.discoveryRetryMs = this.pollingInterval;

    this.sessionStore = new SessionStore(path.join(api.user.storagePath(), PLUGIN_NAME));

    // A linked Coway account wins over a saved password. The password login
    // stays as a fallback until Coway retires it.
    let linked = false;
    if (deviceFlowAvailable()) {
      try {
        linked = this.sessionStore.hasSession();
      } catch (err) {
        // Don't let an unreadable session file stop Homebridge from starting.
        this.log.warn(
          `Could not read the Coway sign-in file: ${err instanceof Error ? err.message : String(err)}. ` +
          'Using the password login if one is configured.',
        );
      }
    }
    let auth: AuthProvider;
    if (linked) {
      auth = new DeviceFlowAuth(this.sessionStore, this.log);
    } else if (config?.username && config?.password) {
      auth = new PasswordAuth({
        username: config.username,
        password: config.password,
        skipPasswordChange: config.skipPasswordChange ?? true,
        log: this.log,
      });
      if (deviceFlowAvailable()) {
        this.log.info(
          'Tip: link your Coway account in this plugin\'s settings to use Coway\'s supported sign-in. ' +
          'The plugin then no longer needs your password.',
        );
      }
    } else if (deviceFlowAvailable()) {
      auth = new DeviceFlowAuth(this.sessionStore, this.log);
      this.needsLink = true;
    } else {
      this.log.error('Username and password are required.');
      this.configured = false;
      return;
    }
    this.configured = true;

    this.client = new CowayClient({ auth, log: this.log });
    // The auth provider now owns the password. Drop our reference so a future
    // log of `platform.config` (debug helper, error inspector, etc.) doesn't
    // leak it.
    if (config?.password) config.password = '';

    this.api.on('didFinishLaunching', () => {
      if (this.needsLink) {
        void this.linkFromLog();
      } else {
        this.runDiscovery();
      }
    });
  }

  /**
   * First-time sign-in without the settings page: log Coway's code, wait for
   * the user to approve it, then run discovery. One code per start-up; if it
   * expires, a restart or the settings page starts over.
   */
  private async linkFromLog(): Promise<void> {
    try {
      const endpoints = await getEndpoints(this.log);
      const code = await requestDeviceAuthorization(endpoints, this.sessionStore.deviceId(), this.log);
      this.log.warn(
        `Link your Coway account: open ${code.verificationUriComplete ?? code.verificationUri} ` +
        `on your phone, check that Coway shows the code ${code.userCode}, and approve it. ` +
        `You can also link from this plugin's settings page. The code expires in ` +
        `${Math.round(code.expiresIn / 60)} minutes.`,
      );
      const deadline = Date.now() + code.expiresIn * 1000;
      let interval = code.interval;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, interval * 1000));
        if (Date.now() >= deadline) break;
        let result: PollResult;
        try {
          result = await pollForTokens(endpoints, code.deviceCode, interval);
        } catch (err) {
          // Coway rejected the request itself (a bad client_id, for example):
          // asking again until the code expires can't help.
          if (err instanceof RateLimitedError || err instanceof AuthError) throw err;
          // A dropped connection or a Coway hiccup: back off, then the next
          // poll is the retry (RFC 8628 section 3.5).
          // Never below the interval Coway set, which can exceed the cap.
          interval = Math.max(interval, Math.min(interval * 2, MAX_LINK_POLL_INTERVAL_S));
          this.log.debug(`Coway sign-in check failed: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (result.status === 'approved') {
          this.sessionStore.saveTokens(result.tokens, true);
          this.log.info('Coway account linked.');
          this.runDiscovery();
          return;
        }
        if (result.status === 'denied') {
          this.log.error('Coway sign-in was declined. Restart Homebridge to try again, or link from the plugin settings.');
          return;
        }
        if (result.status === 'expired') break;
        interval = result.interval;
      }
      this.log.error('The Coway sign-in code expired. Restart Homebridge for a new code, or link from the plugin settings.');
    } catch (err) {
      this.log.error(
        `Coway sign-in failed: ${err instanceof Error ? err.message : String(err)}. ` +
        'Restart Homebridge to try again, or link from the plugin settings.',
      );
    }
  }

  /**
   * Run discovery, and on failure schedule a retry with backoff. Without the
   * retry, one transient failure at boot (the Pi comes up before the network,
   * a Coway 5xx wave, an auth blip) left cached accessories restored but
   * never wired: live-looking tiles whose reads served stale values and whose
   * writes silently did nothing until Homebridge was manually restarted.
   */
  private runDiscovery(): void {
    this.discoverDevices().catch(err => {
      // Log only the message — bare Error objects from axios carry .config
      // and .request which include Authorization headers and the login
      // form body (with the password) in their string form.
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ReauthorizationRequiredError) {
        // Retrying can't help until the user links the account again.
        this.log.error(msg);
        return;
      }
      const rateLimited = err instanceof RateLimitedError;
      const delay = rateLimited ? RATE_LIMIT_BACKOFF_MS : this.discoveryRetryMs;
      if (!rateLimited) {
        this.discoveryRetryMs = Math.min(this.discoveryRetryMs * 2, DISCOVERY_RETRY_MAX_MS);
      }
      this.log.error(`Device discovery failed (retrying in ${Math.round(delay / 1000)}s):`, msg);
      setTimeout(() => this.runDiscovery(), delay);
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info(`Loading cached accessory: ${accessory.displayName}`);
    this.accessories.push(accessory);
  }

  async discoverDevices(): Promise<void> {
    if (!this.configured) {
      return;
    }
    await this.client.login();
    const devices = await this.client.listDevices();

    const liveUuids = new Set<string>();
    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(device.deviceId);
      liveUuids.add(uuid);
      // Skip anything already wired: a duplicate row (same serial under two
      // places) or a discovery retry that partially succeeded last time.
      if (this.wired.has(uuid)) continue;
      const existing = this.accessories.find(a => a.UUID === uuid);

      if (existing) {
        existing.context.device = device;
        this.api.updatePlatformAccessories([existing]);
        new AirPurifierAccessory(this, existing, this.pollingInterval);
      } else {
        const accessory = new this.api.platformAccessory(device.name, uuid);
        accessory.context.device = device;
        new AirPurifierAccessory(this, accessory, this.pollingInterval);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        // Track it alongside the cache-restored accessories so a later pass
        // (retry, duplicate row) finds it instead of registering a twin UUID.
        this.accessories.push(accessory);
      }
      this.wired.add(uuid);
    }

    const stale = this.accessories.filter(a => !liveUuids.has(a.UUID));
    if (stale.length === 0) {
      return;
    }
    if (devices.length === 0) {
      // Zero devices while cached accessories exist is far more likely a
      // Coway-side glitch than the user removing every purifier from the
      // account — and unregistering is destructive (room assignments,
      // scenes, and automations go with the accessory). Keep them and let
      // the user remove truly-gone devices from the Homebridge UI.
      this.log.warn(
        `Coway returned zero purifiers but ${stale.length} cached accessory(ies) exist; ` +
        'leaving them registered. Remove them from the Homebridge UI if the devices are really gone.',
      );
      return;
    }
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    for (const gone of stale) {
      const idx = this.accessories.indexOf(gone);
      if (idx >= 0) this.accessories.splice(idx, 1);
    }
  }
}
