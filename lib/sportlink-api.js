/**
 * Direct HTTP client for the Sportlink Navajo API + Keycloak.
 *
 * Replaces the Playwright/browser interaction pattern: all calls go to
 *   /navajo/entity/common/clubweb/<endpoint>
 * with four headers (Bearer token, X-Navajo-Entity, X-Navajo-Instance, X-Navajo-Locale).
 *
 * Auth: Keycloak authorization-code + PKCE as plain HTTP POSTs, TOTP via otplib.
 * Tokens: access 1h / refresh 6h; auto-refresh via grant_type=refresh_token.
 *
 * No new dependencies (Node >= 18 fetch, existing otplib).
 */

const { SPORTLINK_ORIGIN } = require('./sportlink-urls');
const { acquireLock, releaseLock } = require('./sportlink-lock');
const { track, record } = require('./sportlink-auth-log');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { generate: generateTotp } = require('otplib');

const IDP = process.env.SPORTLINK_IDP || 'https://idm.sportlink.com';
const REALM = process.env.SPORTLINK_REALM || 'sportlink';
const CLIENT_ID = process.env.SPORTLINK_CLIENT_ID || 'sportlink-club-web';
const REDIRECT_URI = process.env.SPORTLINK_REDIRECT_URI || `${SPORTLINK_ORIGIN}/`;
const API_BASE = process.env.SPORTLINK_API_BASE || `${SPORTLINK_ORIGIN}/navajo/entity/common/clubweb`;
const TOKEN_CACHE_FILE = process.env.SPORTLINK_TOKEN_CACHE || path.join(process.cwd(), 'data', 'sportlink-tokens.json');

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseFormAction(html) {
  const m = html.match(/action="([^"]+)"/);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

function parseOtpForm(html) {
  const idMatch = html.match(/name="selectedCredentialId"[^>]*value="([^"]*)"/) ||
    html.match(/value="([^"]*)"[^>]*name="selectedCredentialId"/);
  return { action: parseFormAction(html), credentialId: idMatch ? idMatch[1] : null };
}

function parseCodeFromLocation(location) {
  if (!location) return null;
  try {
    return new URL(location).hash ? new URLSearchParams(new URL(location).hash.replace(/^#/, '')).get('code') : null;
  } catch { return null; }
}

/**
 * Full login flow (verified against production):
 *  GET auth URL -> (302 with code) | login form
 *  POST username/password -> TOTP form
 *  POST otp -> 302 with code
 *  exchange code -> tokens
 * If a live Keycloak session cookie jar is supplied (cookiesFor), step 1 may
 * return the code directly (session reuse).
 */
async function login({ username, password, otpSecret, cookiesFor = null, fetchImpl = fetch } = {}) {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = crypto.randomUUID();
  const nonce = crypto.randomUUID();

  const authUrl = `${IDP}/realms/${REALM}/protocol/openid-connect/auth?` + new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state,
    response_mode: 'fragment',
    response_type: 'code',
    scope: 'openid',
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });

  const jar = new Map(); // name -> value
  const putCookies = (headers) => {
    const setc = headers.getSetCookie ? headers.getSetCookie() : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const c of setc) {
      const [pair] = c.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  };
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  if (cookiesFor) {
    for (const [k, v] of Object.entries(cookiesFor)) jar.set(k, v);
  }

  const post = async (url, form, headers = {}) => {
    const body = new URLSearchParams(form).toString();
    return fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers, Cookie: cookieHeader() },
      body,
    });
  };

  // 1) start
  let res = await fetchImpl(authUrl, { redirect: 'manual', headers: { Cookie: cookieHeader() } });
  putCookies(res.headers);
  let html = '';
  let location = res.headers.get('location');
  if (res.status === 302) {
    const code = parseCodeFromLocation(location);
    if (code) return exchangeCode(code, verifier, fetchImpl);
    // follow once (Keycloak sometimes 302s to the login form)
    res = await fetchImpl(new URL(location, IDP).href, { redirect: 'manual', headers: { Cookie: cookieHeader() } });
    putCookies(res.headers);
  }
  html = await res.text();

  // 2) username/password
  const loginAction = parseFormAction(html);
  if (!loginAction) throw new Error('Sportlink login: could not parse login form');
  return track('api', async () => {
    res = await post(loginAction, { username, password, locale: 'nl' }, { Referer: authUrl });
    putCookies(res.headers);
    location = res.headers.get('location');
    html = await res.text();

    // 3) TOTP (only when 2FA step is presented)
    if (html.includes('name="otp"')) {
      const { action: otpAction, credentialId } = parseOtpForm(html);
      if (!otpSecret) throw new Error('Sportlink login: 2FA required but no otpSecret provided');
      const code = await Promise.resolve(generateTotp({ secret: otpSecret }));
      const form = { otp: code, locale: 'nl' };
      if (credentialId) form.selectedCredentialId = credentialId;
      res = await post(otpAction, form, { Referer: authUrl });
      putCookies(res.headers);
      location = res.headers.get('location');
      if (!location || res.status !== 302) {
        html = await res.text().catch(() => '');
        throw new Error(`Sportlink login: TOTP step failed (HTTP ${res.status})`);
      }
    } else if (location) {
      // some flows redirect straight to the code
    } else {
      throw new Error('Sportlink login: unexpected response after password step');
    }

    const code = parseCodeFromLocation(location);
    if (!code) throw new Error('Sportlink login: no authorization code in redirect');
    return exchangeCode(code, verifier, fetchImpl);
  });
}

async function exchangeCode(code, verifier, fetchImpl = fetch) {
  const res = await fetchImpl(`${IDP}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`Sportlink login: token exchange failed (HTTP ${res.status})`);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessExpiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    refreshExpiresAt: Date.now() + (data.refresh_expires_in || 21600) * 1000,
  };
}

async function refreshToken(refreshTokenValue, fetchImpl = fetch) {
  const res = await fetchImpl(`${IDP}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshTokenValue,
      client_id: CLIENT_ID,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    const error = new Error(`Sportlink refresh failed (HTTP ${res.status})`);
    error.invalidGrant = data.error === 'invalid_grant';
    throw error;
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessExpiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    refreshExpiresAt: Date.now() + (data.refresh_expires_in || 21600) * 1000,
  };
}

/** Simple promise pool. */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

class SportlinkApi {
  constructor(options = {}) {
    this.creds = options.credentials || {
      username: process.env.SPORTLINK_USERNAME,
      password: process.env.SPORTLINK_PASSWORD,
      otpSecret: process.env.SPORTLINK_OTP_SECRET,
    };
    this.cacheFile = options.cacheFile !== undefined ? options.cacheFile : TOKEN_CACHE_FILE;
    this.concurrency = options.concurrency || 8;
    this.timeoutMs = options.timeoutMs || 90000;
    this.fetchImpl = options.fetchImpl || fetch;
    this.log = options.log || (() => {});
    this._tokens = null;
    this._union = options.union || null;
    this._club = null;
    this._selectionVersion = 0;
  }

  _loadCache() {
    try { return JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch { return null; }
  }
  _saveCache(tokens) {
    if (!this.cacheFile) return;
    const tmp = `${this.cacheFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(tokens), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
    } catch (err) {
      this.log(`Could not persist Sportlink tokens: ${err.message}`);
    }
  }

  async _ensureTokens(rejected) {
    const usable = t => t?.accessToken && t.accessToken !== rejected && Date.now() < t.accessExpiresAt - 30000;
    if (usable(this._tokens)) return this._tokens;
    if (!this._pendingTokens) {
      this._pendingTokens = this._renewTokens(usable).finally(() => { this._pendingTokens = null; });
    }
    return this._pendingTokens;
  }

  async _renewTokens(usable) {
    const cached = this._loadCache();
    if (usable(cached)) {
      record('api-reuse');
      return this._tokens = cached;
    }
    // Other scheduled jobs share this file. Recheck after waiting for their login.
    const lock = this.cacheFile && `${this.cacheFile}.lock`;
    if (lock) await acquireLock(lock);
    try {
      const current = this._loadCache() || this._tokens;
      if (usable(current)) {
        record('api-reuse');
        return this._tokens = current;
      }
      if (current?.refreshToken && Date.now() < current.refreshExpiresAt - 30000) {
        try {
          this._tokens = await track('refresh', () => refreshToken(current.refreshToken, this.fetchImpl));
          this._saveCache(this._tokens);
          return this._tokens;
        } catch (err) {
          if (!err.invalidGrant) throw err;
          this.log('Sportlink refresh token rejected, logging in again');
        }
      }
      return await this._login();
    } finally {
      if (lock) await releaseLock(lock);
    }
  }

  async _login() {
    if (!this.creds.username || !this.creds.password) {
      throw new Error('SportlinkApi: no credentials and no usable token cache (set SPORTLINK_USERNAME/PASSWORD or SPORTLINK_TOKEN_CACHE)');
    }
    this._tokens = await login({ ...this.creds, fetchImpl: this.fetchImpl });
    this._saveCache(this._tokens);
    return this._tokens;
  }

  /** Resolve the union (e.g. KNVB) + club for the account once, from user/ClubAuthorizations. */
  async _ensureContext() {
    if (this._union && this._club) return { union: this._union, club: this._club };
    if (!this._pendingContext) {
      this._pendingContext = this._resolveContext().finally(() => { this._pendingContext = null; });
    }
    return this._pendingContext;
  }

  async _resolveContext() {
    const data = await this.call('user/ClubAuthorizations', { union: 'Generic' });
    const authorizations = data.ClubAuthorizations || [];
    const first = authorizations.find(item => item.IsSelected) || authorizations[0];
    if (!first) throw new Error('SportlinkApi: user has no club authorizations');
    this._canSelect = (!this._union || this._union === first.UnionId) &&
      (authorizations.length === 1 || authorizations.filter(item => item.IsSelected).length === 1);
    this._union = this._union || first.UnionId;
    this._club = this._club || first.ClubId;
    return { union: this._union, club: this._club };
  }

  /**
   * Call a Navajo endpoint.
   * @param {string} endpoint e.g. "member/MemberHeader"
   * @param {object} opts { params?, body?, method?, union? }
   */
  async call(endpoint, opts = {}) {
    await this._ensureTokens();
    const union = opts.union || (endpoint === 'user/ClubAuthorizations'
      ? 'Generic' : (await this._ensureContext()).union);
    let sentToken, selectionAtSend;
    const doFetch = async () => {
      sentToken = this._tokens.accessToken;
      selectionAtSend = this._selectionVersion;
      const url = new URL(`${API_BASE}/${endpoint}`);
      if (opts.params) for (const [k, v] of Object.entries(opts.params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      const headers = {
        'Authorization': `Bearer ${sentToken}`,
        'X-Navajo-Entity': endpoint,
        'X-Navajo-Instance': union,
        'X-Navajo-Locale': 'nl',
      };
      const body = opts.body !== undefined ? JSON.stringify(opts.body) : null;
      if (body) headers['Content-Type'] = 'application/json';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        return await this.fetchImpl(url.href, { method: opts.method || (body ? 'POST' : 'GET'), headers, body, signal: controller.signal });
      } finally { clearTimeout(timer); }
    };

    let res = await doFetch();
    if (res.status === 401) {
      await this._ensureTokens(sentToken);
      res = await doFetch();
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    // Sportlink can lose the selected club while the identity session is valid.
    // Restore it once for concurrent reads, without starting a browser login.
    if (!opts.union && !opts.clubRetried && this._canSelect && this._club &&
        Array.isArray(data?.ViolationCodes) && data.ViolationCodes.includes('NOT_AUTHORIZED_MISSING_CLUB')) {
      // A token may outlive several club selections. Late responses from
      // before a successful repair should use it, not trigger another PUT.
      if (selectionAtSend === this._selectionVersion && sentToken === this._tokens.accessToken) {
        if (!this._selecting) {
          this._selecting = track('select', async () => {
            const selected = await this.call('user/SelectClub', {
              method: 'PUT', union: 'Generic', body: { ClubId: this._club, UnionId: union }
            });
            if (selected?.UnionId !== union || selected.ClubId !== this._club) {
              throw new Error('Sportlink returned an unexpected club selection');
            }
            this._selectionVersion++;
          }).finally(() => { this._selecting = null; });
        }
        await this._selecting;
      }
      return this.call(endpoint, { ...opts, clubRetried: true });
    }
    if (!res.ok || (data && typeof data === 'object' && data.Error === true && !opts.allowError)) {
      const message = data && data.Message ? `${data.Message}${data.ViolationCodes ? ' ' + JSON.stringify(data.ViolationCodes) : ''}` : `HTTP ${res.status}`;
      const err = new Error(`Sportlink ${endpoint} failed: ${message}`);
      err.status = res.status;
      err.data = data;
      err.endpoint = endpoint;
      throw err;
    }
    return data;
  }

  /** Parallel worker for independent calls. */
  async callAll(calls) {
    return pool(calls, this.concurrency, (c) => this.call(c.endpoint, c.opts || {}));
  }

  async close() { /* no persistent resources currently */ }
}

module.exports = { SportlinkApi, login, refreshToken, API_BASE, IDP, REALM, CLIENT_ID, REDIRECT_URI };
