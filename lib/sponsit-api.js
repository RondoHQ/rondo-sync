/**
 * Browser-free Sponsit client.
 *
 * Sponsit (account.sponsit.nl) is a Laravel + Inertia app: data pages are
 * served as JSON when requested with the X-Inertia headers, and login is the
 * standard Breeze flow (email/password + optional two-factor) over form POSTs.
 * Both were verified live (2026-11-29), so the browser is no longer required:
 *
 *   GET  /login                     -> CSRF token + cookies
 *   POST /login                     -> 302 (two-factor-challenge or app)
 *   POST /two-factor-challenge      -> 302 app (when 2FA is enabled)
 *   GET  /contacts (HTML)           -> Inertia component + version
 *   GET  /contacts?page=N (Inertia) -> JSON
 *
 * Interface-compatible with SponsitSession (requestInertia / requestFile /
 * close / relogin / withSession), so lib/sponsit-client.js and the steps work
 * unchanged. Session cookies are cached to disk (data/sponsit-session-cache.json)
 * for cross-process reuse; Sponsit sessions last ~4h, cache TTL is 3h — the
 * same policy as the browser storage-state cache.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { readEnv } = require('./utils');
const { decodeBase32, generateTotpWithKey, parseOtpAuthUrl, extractTotpSecret } = require('./totp');

const CACHE_FILE = path.join(process.cwd(), 'data', 'sponsit-session-cache.json');

// Sponsit's observed session lifetime is four hours (same constant the browser
// session uses). Refresh before that hard boundary.
const MAX_SESSION_AGE_MS = 3 * 60 * 60 * 1000;

class SponsitRequestError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SponsitRequestError';
    this.status = options.status || null;
    this.url = options.url || null;
    this.retryable = options.retryable === true;
  }
}

function validateSponsitUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:') {
    throw new Error('SPONSIT_URL must use HTTPS to protect the login credentials');
  }
  return url.origin;
}

function generateSponsitTotp(value) {
  const parsed = parseOtpAuthUrl(String(value || '').trim());
  const secret = extractTotpSecret(value);
  const key = decodeBase32(secret);
  if (key.length === 0) throw new Error('SPONSIT_OTP_SECRET is not valid Base32');
  return generateTotpWithKey(
    key,
    parsed?.digits || 6,
    parsed?.period || 30,
    parsed?.algorithm || 'SHA1'
  );
}

/** Extract the Inertia component/version from a page's data-page attribute. */
function parseDataPage(html) {
  const match = html.match(/data-page="([^"]+)"/);
  if (!match) return null;
  try {
    return JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
}

function parseCsrfToken(html) {
  const m = html.match(/name="csrf-token" content="([^"]+)"/);
  return m ? m[1] : null;
}

class SponsitApi {
  constructor(options = {}) {
    const configuredUrl = options.url || readEnv('SPONSIT_URL');
    this.origin = configuredUrl ? validateSponsitUrl(configuredUrl) : '';
    this.username = options.username || readEnv('SPONSIT_USERNAME');
    this.password = options.password || readEnv('SPONSIT_PASSWORD');
    this.otpSecret = options.otpSecret || readEnv('SPONSIT_OTP_SECRET');
    this.logger = options.logger || null;
    this.useCache = options.useCache !== false;
    this.cacheFile = options.cacheFile || CACHE_FILE;
    this.fetchImpl = options.fetchImpl || fetch;
    this.timeoutMs = options.timeoutMs || 30000;
    this._cookies = new Map();
    this._inertiaVersion = null;
    this._authenticated = false;
    this._loginCount = 0;
    this._reusedFromCache = false;
  }

  _cookieHeader() {
    return [...this._cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _putCookies(headers) {
    const setc = headers.getSetCookie ? headers.getSetCookie() : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const c of setc) {
      const [pair] = c.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (value === '' || /expires=Thu, 01 Jan 1970/i.test(c)) this._cookies.delete(name);
        else this._cookies.set(name, value);
      }
    }
  }

  async _fetch(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...options, signal: controller.signal,
        headers: { Cookie: this._cookieHeader(), ...(options.headers || {}) } });
      this._putCookies(res.headers);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Authenticate (or reuse a valid cached session).
   * @returns {Promise<boolean>} true when a fresh login was performed
   */
  async ensureAuth() {
    if (this._authenticated) return false;
    if (this.useCache) {
      const cached = await this._loadCache();
      if (cached) {
        this._cookies = new Map(Object.entries(cached.cookies || {}));
        this._inertiaVersion = cached.inertiaVersion || null;
        this._reusedFromCache = true;
        // Probe: an expired session redirects to /login.
        const res = await this._fetch(new URL('/contacts', this.origin).toString());
        const contentType = res.headers.get('content-type') || '';
        if (res.status < 400 && !res.url.includes('/login') && contentType.includes('html')) {
          this._authenticated = true;
          const page = parseDataPage(await res.text().catch(() => ''));
          if (page) this._inertiaVersion = page.version || this._inertiaVersion;
          this.logger?.verbose('Reused cached Sponsit session');
          return false;
        }
        await this._invalidateCache();
        this.logger?.verbose('Cached Sponsit session expired; logging in again');
      }
    }
    await this._login();
    this._authenticated = true;
    return true;
  }

  async _login() {
    this._validateConfiguration();

    // 1) GET /login — CSRF token + session cookies
    let res = await this._fetch(new URL('/login', this.origin).toString());
    let html = await res.text();
    let csrf = parseCsrfToken(html);
    if (!csrf) {
      // Some deployments serve the token via the meta tag only.
      const meta = html.match(/<meta[^>]*name="csrf-token"[^>]*content="([^"]+)"/);
      csrf = meta ? meta[1] : null;
    }
    if (!csrf) throw new Error('Sponsit login: could not find a CSRF token');

    // 2) POST /login — email + password
    res = await this._fetch(new URL('/login', this.origin).toString(), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: this.username, password: this.password, _token: csrf }).toString(),
    });
    let location = res.headers.get('location') || '';
    if (res.status !== 302 || location.includes('/login')) {
      throw new Error(`Sponsit login failed (HTTP ${res.status})`);
    }

    // 3) Two-factor challenge, when present
    if (location.includes('/two-factor-challenge')) {
      if (!this.otpSecret) throw new Error('Sponsit login: 2FA required but no SPONSIT_OTP_SECRET provided');
      const code = generateSponsitTotp(this.otpSecret);
      if (!/^\d{6}$/.test(code)) throw new Error('Sponsit login: failed to generate a valid OTP code');
      res = await this._fetch(new URL(location.split('?')[0], this.origin).toString(), {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, _token: csrf }).toString(),
      });
      location = res.headers.get('location') || '';
      if (res.status !== 302 || location.includes('/login')) {
        throw new Error(`Sponsit two-factor authentication was rejected (HTTP ${res.status})`);
      }
    }

    // 4) Validate: the protected contacts page must render its Inertia component,
    //    and capture the Inertia version for JSON reads.
    res = await this._fetch(new URL('/contacts', this.origin).toString());
    if (res.url.includes('/login') || res.status >= 400) {
      throw new Error('Sponsit login failed: protected contacts page is unavailable');
    }
    const page = parseDataPage(await res.text());
    if (!page || page.component !== 'Contacts/Index') {
      throw new Error('Sponsit login failed: protected contacts page is unavailable');
    }
    this._inertiaVersion = page.version || null;
    this._loginCount++;
    await this._saveCache();
    this.logger?.verbose('Sponsit login successful (direct HTTP)');
  }

  /**
   * Fetch an authenticated Inertia page as JSON.
   * Same contract as SponsitSession.requestInertia.
   */
  async requestInertia(relativeUrl, options = {}) {
    const retryAuth = options.retryAuth !== false;
    await this.ensureAuth();

    const url = new URL(relativeUrl, this.origin).toString();
    const headers = {
      Accept: 'text/html, application/xhtml+xml',
      'X-Inertia': 'true',
      'X-Requested-With': 'XMLHttpRequest'
    };
    if (this._inertiaVersion) headers['X-Inertia-Version'] = this._inertiaVersion;

    let response;
    try {
      response = await this._fetch(url, { headers });
    } catch (error) {
      throw new SponsitRequestError(`Sponsit request failed: ${error.message}`, { url, retryable: true });
    }

    const status = response.status;
    const contentType = response.headers.get('content-type') || '';
    const finalUrl = response.url;
    const authenticationLost = [401, 419].includes(status)
      || finalUrl.includes('/login')
      || !contentType.includes('json');

    if (authenticationLost && retryAuth) {
      this.logger?.verbose('Sponsit session expired while reading data; logging in again');
      this._authenticated = false;
      await this.ensureAuth();
      return this.requestInertia(relativeUrl, { retryAuth: false });
    }

    if (!response.ok || !contentType.includes('json')) {
      throw new SponsitRequestError(
        `Sponsit returned HTTP ${status} for ${new URL(finalUrl, this.origin).pathname}`,
        { status, url: finalUrl, retryable: status === 429 || status >= 500 }
      );
    }

    try {
      return await response.json();
    } catch (error) {
      throw new SponsitRequestError(`Invalid Sponsit JSON response: ${error.message}`, { status, url: finalUrl, retryable: false });
    }
  }

  /**
   * Download one authenticated Sponsit file without exposing session cookies.
   * Same contract as SponsitSession.requestFile.
   */
  async requestFile(relativeUrl, options = {}) {
    const retryAuth = options.retryAuth !== false;
    const maxBytes = Number(options.maxBytes || 5 * 1024 * 1024);
    await this.ensureAuth();

    const target = new URL(relativeUrl, this.origin);
    if (target.origin !== this.origin) {
      throw new SponsitRequestError('Sponsit file URL must stay on the configured origin', {
        url: target.toString(), retryable: false
      });
    }

    let response;
    try {
      response = await this._fetch(target.toString());
    } catch (error) {
      throw new SponsitRequestError(`Sponsit file request failed: ${error.message}`, { url: target.toString(), retryable: true });
    }

    const status = response.status;
    const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const finalUrl = response.url;
    const authenticationLost = [401, 419].includes(status)
      || finalUrl.includes('/login')
      || contentType === 'text/html';

    if (authenticationLost && retryAuth) {
      this.logger?.verbose('Sponsit session expired while downloading a file; logging in again');
      this._authenticated = false;
      await this.ensureAuth();
      return this.requestFile(relativeUrl, { ...options, retryAuth: false });
    }
    if (!response.ok) {
      throw new SponsitRequestError(`Sponsit returned HTTP ${status} for ${new URL(finalUrl, this.origin).pathname}`, {
        status, url: finalUrl, retryable: status === 429 || status >= 500
      });
    }
    if (!contentType.startsWith('image/')) {
      throw new SponsitRequestError(`Sponsit logo has unsupported content type ${contentType || 'unknown'}`, {
        status, url: finalUrl, retryable: false
      });
    }

    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > maxBytes) {
      throw new SponsitRequestError('Sponsit logo exceeds the 5MB import limit', { status, url: finalUrl, retryable: false });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new SponsitRequestError('Sponsit logo exceeds the 5MB import limit', { status, url: finalUrl, retryable: false });
    }

    return { buffer, contentType };
  }

  async relogin() {
    this._authenticated = false;
    await this._login();
    this._authenticated = true;
  }

  async close() { /* no persistent resources */ }

  get loginCount() { return this._loginCount; }
  get reusedFromCache() { return this._reusedFromCache; }

  static async withSession(options, fn) {
    const client = new SponsitApi(options);
    try {
      await client.ensureAuth();
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  _validateConfiguration() {
    if (!this.origin || !this.username || !this.password) {
      throw new Error('Missing SPONSIT_URL, SPONSIT_USERNAME or SPONSIT_PASSWORD');
    }
  }

  async _loadCache() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.cacheFile, 'utf8'));
      if (!raw || !raw.cookies || Date.now() > raw.expiresAt) return null;
      return raw;
    } catch {
      return null;
    }
  }

  async _saveCache() {
    if (!this.useCache) return;
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
      const payload = {
        username: this.username,
        inertiaVersion: this._inertiaVersion,
        cookies: Object.fromEntries(this._cookies),
        savedAt: Date.now(),
        expiresAt: Date.now() + MAX_SESSION_AGE_MS
      };
      await fsp.writeFile(this.cacheFile, JSON.stringify(payload), { mode: 0o600 });
    } catch (error) {
      this.logger?.verbose?.(`Could not cache Sponsit session: ${error.message}`);
    }
  }

  async _invalidateCache() {
    await fsp.unlink(this.cacheFile).catch(() => {});
  }
}

module.exports = {
  SponsitApi,
  SponsitRequestError,
  generateSponsitTotp,
  validateSponsitUrl,
  parseDataPage,
  parseCsrfToken,
  CACHE_FILE
};
