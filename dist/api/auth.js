"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RATE_LIMIT_BACKOFF_MS = exports.RateLimitedError = exports.AuthError = exports.COWAY_AUTH_HOST = void 0;
exports.assertCowayHost = assertCowayHost;
const url_1 = require("url");
exports.COWAY_AUTH_HOST = 'id.coway.com';
class AuthError extends Error {
}
exports.AuthError = AuthError;
class RateLimitedError extends Error {
}
exports.RateLimitedError = RateLimitedError;
// How long to stay away after a RateLimitedError: the full hour Coway's own
// error message asks for. Retrying sooner deepens the block.
exports.RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;
/**
 * Throw an AuthError if `rawUrl` doesn't parse, isn't HTTPS, or isn't on the
 * host we expect. The sign-in endpoints come from Coway's discovery document,
 * and tokens must only ever go to Coway's own sign-in host.
 */
function assertCowayHost(rawUrl, expectedHost, context) {
    let parsed;
    try {
        parsed = new url_1.URL(rawUrl);
    }
    catch {
        throw new AuthError(`Coway returned an invalid URL for ${context}.`);
    }
    if (parsed.hostname !== expectedHost) {
        throw new AuthError(`Coway ${context} URL host mismatch: expected ${expectedHost}, got ${parsed.hostname}.`);
    }
    if (parsed.protocol !== 'https:') {
        throw new AuthError(`Coway ${context} URL is not HTTPS: got ${parsed.protocol}.`);
    }
}
//# sourceMappingURL=auth.js.map