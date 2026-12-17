"use strict";
// All Coway URL, parameter, and protocol literals live here — including the
// control-register vocabulary (Attribute/ModeValue/etc.), which serves BOTH
// directions: the write path sends these codes as commands, and the read path
// looks the same keys up in the /status response. One table, so the two
// sides can't drift.
// Source: RobertD502/cowayaio, kept in step through v0.2.8 (Oct 2026).
// OrigamiDream/homebridge-coway is on older endpoints
// (iocareapi.iot.coway.com vs cowayaio's iocare.iotsvc.coway.com) and was
// not used as the URL source.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ErrorMessage = exports.CATEGORY_NAME = exports.SensorKey = exports.StatusKey = exports.LightMode = exports.ModeValue = exports.PowerValue = exports.Attribute = exports.Header = exports.DEVICE_FLOW_CLIENT_ID = exports.DeviceFlow = exports.R2_XSRF_COOKIE = exports.Parameter = exports.Endpoint = void 0;
const settings_1 = require("../settings");
exports.Endpoint = {
    // Token + JSON-API host
    BASE_URI: 'https://iocare.iotsvc.coway.com/api/v1',
    GET_TOKEN: '/com/token',
    TOKEN_REFRESH: '/com/refresh-token',
    USER_INFO: '/com/my-info',
    PLACES: '/com/places',
    AIR: '/air/devices',
    NOTICES: '/com/notices',
    // Per-device reads under `${DEVICES}/{serial}`: /connection (online or
    // not), /status (control state and the air quality grade), and /sensor
    // (particulate readings).
    DEVICES: '/com/devices',
    // OAuth / OIDC
    OAUTH_URL: 'https://id.coway.com/auth/realms/cw-account/protocol/openid-connect/auth',
    REDIRECT_URL: 'https://iocare-redirect.iotsvc.coway.com/redirect_bridge_empty.html',
    // r2 login, used by accounts Coway isn't prompting for a password change
    R2_OAUTH_URL: 'https://id.coway.com/r2/authorization/oidc/auth',
    R2_AUTHENTICATE_URL: 'https://id.coway.com/r2/authorization/authenticate-rest',
};
exports.Parameter = {
    CLIENT_ID: 'cwid-prd-iocare-plus-25MJGcYX',
    CLIENT_NAME: 'IOCARE',
    TIMEZONE: 'America/Kentucky/Louisville',
};
// CSRF cookie set when an r2 login session starts; its value goes back as the
// x-xsrf-token header on the credentials POST.
exports.R2_XSRF_COOKIE = 'cwxsrf';
// Coway ID device authorization (OAuth 2.0 Device Authorization Grant, RFC
// 8628): the user approves the plugin on Coway's own page, so the plugin never
// holds their password. Endpoint URLs come from the discovery document.
exports.DeviceFlow = {
    DISCOVERY_URL: 'https://id.coway.com/r2/authorization/.well-known/openid-configuration',
    // Coway requires exactly this scope; offline_access is what grants a refresh token.
    SCOPE: 'openid offline_access device',
    GRANT_TYPE: 'urn:ietf:params:oauth:grant-type:device_code',
    // Shown on Coway's approval screen; at most 64 characters.
    DEVICE_NAME: 'Homebridge Airmega',
};
// The public client_id Coway issued for this plugin is
// 'ha-plugin-hbai-prd-HQYQ2toI'. It stays empty until Coway allows the
// purifier status, connection, and sensor reads for it. An empty value
// switches the device flow off (password login only).
exports.DEVICE_FLOW_CLIENT_ID = '';
exports.Header = {
    // Region header sent on JSON-API calls. Fixed to NUS (North
    // America) for now, matching cowayaio; the client fetches the account's
    // countryCode at login, so regionalization would derive this from that
    // instead — one constant to change when that day comes.
    REGION: 'NUS',
    // Used for the OAuth GET (mimics a browser hitting the keycloak login page).
    ACCEPT: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ACCEPT_LANG: 'en',
    // Used on JSON API calls.
    COWAY_LANGUAGE: 'en-US,en;q=0.9',
    CONTENT_JSON: 'application/json',
    // Sent on every request. Coway tells IoCare+ clients apart by User-Agent
    // (cowayaio's maintainer arranged this with Coway for Home Assistant
    // traffic), so identify this plugin by name and version rather than
    // borrowing another client's.
    USER_AGENT: `${settings_1.PLUGIN_NAME}/${settings_1.PLUGIN_VERSION}`,
};
// --- Control registers ---
// Coway addresses each control via a hex-string "attribute" key. The control
// endpoint accepts {attributes: {<key>: <value>}, ...}; command values are
// strings. The /status response reports state under the SAME keys but
// with numeric values, so readers compare via String(value) against the
// command-value constants below.
exports.Attribute = {
    POWER: '0001', // PowerValue below
    MODE: '0002', // ModeValue below
    FAN_SPEED: '0003', // '1' | '2' | '3' (device may REPORT higher values in special modes)
    LIGHT: '0007', // LightMode below (400S-family binary semantics)
    TIMER: '0008', // minutes: 0 | 60 | 120 | 240 | 480
    BUTTON_LOCK: '0024', // 0=off, 1=on
    SMART_SENSITIVITY: '000A', // 1=sensitive, 2=moderate, 3=insensitive
};
// Power register (0x0001) values.
exports.PowerValue = {
    OFF: '0',
    ON: '1',
};
// Mode register (0x0002) values, keyed by cowayaio's naming.
exports.ModeValue = {
    AUTO: '1',
    NIGHT: '2', // surfaced as the "Sleep" preset switch in HomeKit
    RAPID: '5', // 250S only — surfaced as the "Smart" preset switch where supported
    ECO: '6', // surfaced as the "Eco" preset switch in HomeKit
};
// Light register (0x0007) values — 400S-family binary semantics (0=off, 2=on).
// The 250S and IconS use the SAME register with inverted, multi-mode values
// (cowayaio: ON='0', AQI_OFF='1', OFF='2', HALF_OFF='3'), which is why the
// light switch is gated per model in deviceCodes.ts rather than exposed
// universally.
exports.LightMode = {
    OFF: '0',
    ON: '2',
};
// Read-only keys in the /status response. Coway's IoT team documented these
// (Dec 2026): the purifier computes its own air quality grade, 1 (best) to 4
// (worst), and the same grade drives its indicator light. 0 or a missing key
// means no grade. The IoCare app prefers the PM10 grade when both exist.
exports.StatusKey = {
    PM10_GRADE: '000E',
    PM25_GRADE: '002F', // only on models that report it
};
// Keys inside the /sensor response's sensorInfo attributes. NOTE: a different
// namespace from the control registers above, despite the identical-looking
// keys — sensor '0001' is PM2.5 while control '0001' is power.
exports.SensorKey = {
    PM25: '0001',
    PM10: '0002',
    PM25_IDX: 'PM25_IDX', // placeholder on models without a real PM2.5 sensor
    PM10_IDX: 'PM10_IDX',
    PRE_FILTER_USED_PCT: '0011', // sensor-derived fallback when /supplies is empty
    MAX2_FILTER_USED_PCT: '0012',
};
// Coway returns this localized string for air-purifier devices in the place-listing
// response. Verified live against the 400S — value is Korean even on a US-region
// account, so do not translate; match the literal.
exports.CATEGORY_NAME = '청정기';
// Error message strings Coway returns on the token endpoint.
// We match these to surface specific exceptions instead of a generic failure.
exports.ErrorMessage = {
    BAD_TOKEN: 'Unauthenticated (crypto/rsa: verification error)',
    EXPIRED_TOKEN: 'Unauthenticated (Token is expired)',
    INVALID_REFRESH_TOKEN: '통합회원 토큰 갱신 오류 (error: invalid_grant)(error_desc: Invalid refresh token)',
    INVALID_GRANT: '통합회원 토큰 발급 오류 (error: invalid_grant)(error_desc: Code not valid)',
};
//# sourceMappingURL=endpoints.js.map