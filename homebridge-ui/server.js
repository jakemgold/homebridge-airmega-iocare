'use strict';

// Server side of the plugin's settings page in the Homebridge UI. It runs the
// Coway device flow on the user's behalf and stores the resulting session
// where the plugin reads it at start-up. It reuses the plugin's compiled code
// in ../dist, so `npm run build` must run before this file works.

const path = require('path');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const qrcode = require('qrcode-generator');

const { PLUGIN_NAME } = require('../dist/settings.js');
const { AuthError, RateLimitedError } = require('../dist/api/auth.js');
const { SessionStore } = require('../dist/api/sessionStore.js');
const {
  MAX_LINK_POLL_INTERVAL_S, deviceFlowAvailable, getEndpoints, pollForTokens, requestDeviceAuthorization,
  revokeRefreshToken,
} = require('../dist/api/deviceFlow.js');

// The settings server has no Homebridge logger; send the shared code's log
// lines to the UI server's own output instead.
const log = {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  debug: () => undefined,
};

class AirmegaUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.store = new SessionStore(path.join(this.homebridgeStoragePath, PLUGIN_NAME));
    // The code the user is approving right now, if any.
    this.pending = null;

    this.onRequest('/status', () => this.status());
    this.onRequest('/link/start', () => this.startLink());
    this.onRequest('/link/poll', () => this.pollLink());
    this.onRequest('/link/cancel', () => this.cancelLink());
    this.onRequest('/unlink', () => this.unlink());
    this.ready();
  }

  status() {
    if (!deviceFlowAvailable()) {
      return { available: false, linked: false };
    }
    const session = this.store.load();
    return { available: true, linked: !!session.refreshToken, linkedAt: session.linkedAt || null };
  }

  async startLink() {
    if (!deviceFlowAvailable()) {
      throw new RequestError('Coway has not issued this plugin a sign-in ID yet.', { status: 400 });
    }
    try {
      const endpoints = await getEndpoints(log);
      const code = await requestDeviceAuthorization(endpoints, this.store.deviceId(), log);
      this.pending = {
        endpoints,
        deviceCode: code.deviceCode,
        interval: code.interval,
        expiresAt: Date.now() + code.expiresIn * 1000,
        nextPollAt: Date.now() + code.interval * 1000,
      };
      const link = code.verificationUriComplete || code.verificationUri;
      const qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();
      const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      return {
        userCode: code.userCode,
        link,
        expiresIn: code.expiresIn,
        interval: code.interval,
        // An <img> data URL rather than inline SVG markup: an image can't run script.
        qrImage: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
      };
    } catch (err) {
      throw new RequestError(messageOf(err), { status: 502 });
    }
  }

  async pollLink() {
    const pending = this.pending;
    if (!pending) {
      return { status: 'idle' };
    }
    if (Date.now() >= pending.expiresAt) {
      this.pending = null;
      return { status: 'expired' };
    }
    // The page asks on a timer, and two open pages could ask at once. Never
    // call Coway faster than its interval, and only one check at a time.
    if (pending.inFlight || Date.now() < pending.nextPollAt) {
      return { status: 'pending', interval: pending.interval };
    }

    pending.inFlight = true;
    let result;
    try {
      result = await pollForTokens(pending.endpoints, pending.deviceCode, pending.interval);
    } catch (err) {
      if (this.pending !== pending) {
        return { status: 'idle' };
      }
      // Rate limited, or Coway rejected the request itself (a bad client_id,
      // for example): asking again until the code expires can't help.
      if (err instanceof RateLimitedError || err instanceof AuthError) {
        this.pending = null;
        throw new RequestError(messageOf(err), { status: err instanceof RateLimitedError ? 429 : 502 });
      }
      // A dropped connection or a Coway hiccup: back off, then the next poll
      // is the retry (RFC 8628 section 3.5).
      // Never below the interval Coway set, which can exceed the cap.
      pending.interval = Math.max(pending.interval, Math.min(pending.interval * 2, MAX_LINK_POLL_INTERVAL_S));
      pending.nextPollAt = Date.now() + pending.interval * 1000;
      return { status: 'pending', interval: pending.interval };
    } finally {
      pending.inFlight = false;
    }

    // Cancelled, or replaced by a new code, while Coway was answering.
    if (this.pending !== pending) {
      return { status: 'idle' };
    }
    if (result.status === 'pending') {
      pending.interval = result.interval;
      pending.nextPollAt = Date.now() + result.interval * 1000;
      return { status: 'pending', interval: result.interval };
    }
    this.pending = null;
    if (result.status === 'approved') {
      this.store.saveTokens(result.tokens, true);
    }
    return { status: result.status };
  }

  cancelLink() {
    this.pending = null;
    return { status: 'idle' };
  }

  async unlink() {
    const session = this.store.load();
    // Drop the local tokens first, so a refresh the plugin runs meanwhile
    // can't save them back (the plugin only saves over the token it started
    // with).
    this.store.clearTokens();
    if (session.refreshToken && deviceFlowAvailable()) {
      try {
        const endpoints = await getEndpoints(log);
        await revokeRefreshToken(endpoints, session.refreshToken, log);
      } catch (err) {
        // Best-effort, per Coway's guide: the local tokens are gone either way.
        log.warn(`Coway sign-in revocation failed: ${messageOf(err)}`);
      }
    }
    return { linked: false };
  }
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

(() => new AirmegaUiServer())();
