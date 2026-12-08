'use strict';

// Server side of the plugin's settings page in the Homebridge UI. It runs the
// Coway device flow on the user's behalf and stores the resulting session
// where the plugin reads it at start-up. It reuses the plugin's compiled code
// in ../dist, so `npm run build` must run before this file works.

const path = require('path');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const qrcode = require('qrcode-generator');

const { PLUGIN_NAME } = require('../dist/settings.js');
const { RateLimitedError } = require('../dist/api/auth.js');
const { SessionStore } = require('../dist/api/sessionStore.js');
const {
  deviceFlowAvailable, getEndpoints, pollForTokens, requestDeviceAuthorization, revokeRefreshToken,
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
    // The page asks on a timer; never call Coway faster than its interval.
    if (Date.now() < pending.nextPollAt) {
      return { status: 'pending', interval: pending.interval };
    }

    let result;
    try {
      result = await pollForTokens(pending.endpoints, pending.deviceCode, pending.interval);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        this.pending = null;
        throw new RequestError(messageOf(err), { status: 429 });
      }
      // A dropped connection or a Coway hiccup: the next poll is the retry.
      pending.nextPollAt = Date.now() + pending.interval * 1000;
      return { status: 'pending', interval: pending.interval };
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
    if (session.refreshToken && deviceFlowAvailable()) {
      try {
        const endpoints = await getEndpoints(log);
        await revokeRefreshToken(endpoints, session.refreshToken, log);
      } catch (err) {
        // Best-effort, per Coway's guide: drop the local tokens either way.
        log.warn(`Coway sign-in revocation failed: ${messageOf(err)}`);
      }
    }
    this.store.clearTokens();
    return { linked: false };
  }
}

function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}

(() => new AirmegaUiServer())();
