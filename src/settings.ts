export const PLATFORM_NAME = 'AirmegaPlatform';
export const PLUGIN_NAME = 'homebridge-airmega-iocare';

// package.json sits outside rootDir, so it can't be imported; read it at
// runtime instead (dist/settings.js resolves it from the package root).
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const PLUGIN_VERSION: string = require('../package.json').version;

export const DEFAULT_POLL_SECONDS = 60;
// Coway's IoT team: never poll a purifier more than once a minute.
export const MIN_POLL_SECONDS = 60;
// One day. Node's timers overflow past about 24.8 days and then fire after
// 1 ms, which would poll Coway nonstop.
export const MAX_POLL_SECONDS = 86400;
