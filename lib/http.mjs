import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from './vault.mjs';
import os from 'node:os';
import { URL } from 'node:url';

/** Site root from the environment; empty when the user has not configured one. */
export const DEFAULT_BASE = process.env.MOODLE_BASE_URL || '';

export const MISSING_SITE =
  'No Moodle site configured. Run "node cli.mjs vault init" or set MOODLE_BASE_URL.';

/** Trim whitespace and any trailing slashes from a configured site URL. */
export function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

// URLs carry credentials by accident more often than by design: a token in a pluginfile
// query string, a login/password pair in a token request. Everything written to the debug
// log passes through here first, so a query string can never reach a log file or a terminal.
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>]+/gi;
const SECRET_PARAM = /(^|[?&\s])(?:password|passwd|pwd|token|wstoken|logintoken|privatetoken|access_token|refresh_token|sesskey|secret|session|api[_-]?key)=[^&\s"'<>]*/gi;

/** Drop the userinfo and the query string from a URL. */
export function redactUrl(value) {
  try {
    const u = new URL(String(value));
    const auth = u.username || u.password ? '<redacted>@' : '';
    const query = u.search ? '?<redacted>' : '';
    return u.protocol + '//' + auth + u.host + u.pathname + query;
  } catch {
    return '<redacted-url>';
  }
}

/** Redact URLs and secret-looking parameters from any value. */
export function redact(value) {
  const text = typeof value === 'string' ? value : String(value);
  return text
    .replace(URL_IN_TEXT, (match) => redactUrl(match))
    .replace(SECRET_PARAM, (match, prefix) => prefix + '<redacted>');
}

// Query parameters that must never leave the process: they authenticate the request.
const SECRET_PARAMS = new Set([
  'password',
  'passwd',
  'pwd',
  'token',
  'wstoken',
  'logintoken',
  'secret',
  'session',
  'api_key',
  'apikey', 'api-key', 'sesskey', 'privatetoken', 'access_token', 'refresh_token',
]);

/** Remove credential-bearing query parameters from a single URL. */
export function stripUrlSecrets(value) {
  const text = String(value);
  try {
    const u = new URL(text);
    let changed = Boolean(u.username || u.password);
    u.username = u.password = '';
    if (u.hash && /token|password|sesskey/i.test(u.hash)) {
      u.hash = '';
      changed = true;
    }
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? u.toString() : text;
  } catch {
    return text
      .replace(
        /([?&])(?:password|passwd|pwd|token|wstoken|logintoken|privatetoken|access_token|refresh_token|sesskey|secret|session|api[_-]?key)=[^&\s"'<>]*/gi,
        '$1',
      )
      .replace(/\?&/, '?')
      .replace(/[?&]$/, '');
  }
}

/**
 * Deep copy with every URL stripped of its credentials. Used for anything that leaves the
 * process: MCP tool output, the course dumps on disk, CLI --json payloads.
 */
export function scrub(value) {
  if (typeof value === 'string') {
    return value.replace(URL_IN_TEXT, (url) => stripUrlSecrets(url.replace(/&amp;/gi, '&')))
      .replace(SECRET_PARAM, '$1[redacted]');
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key !== '__proto__' && !SECRET_PARAMS.has(key.toLowerCase())) out[key] = scrub(item);
    }
    return out;
  }
  return value;
}

export function log(...args) {
  if (process.env.MOODLE_DEBUG) {
    process.stderr.write('[moodle] ' + args.map((a) => redact(a)).join(' ') + '\n');
  }
}

function ipv4Of(ifName) {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (name !== ifName) continue;
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && a.address !== '127.0.0.1') return a.address;
    }
  }
  return null;
}

/** Address of the physical interface that actually reaches the LMS. */
export function detectLocalAddress() {
  if (process.env.MOODLE_NO_BIND) return null;
  if (process.env.MOODLE_LOCAL_ADDR) return process.env.MOODLE_LOCAL_ADDR;
  return ipv4Of('en0') || ipv4Of('en1') || null;
}

const TLS_VERIFY_ERRORS = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// Same directory as the vault: MOODLE_SECRETS_DIR, or <repo>/.secrets by default.
export function checkedUrl(value, baseUrl, fileOnly = false) {
  const base = new URL(baseUrl);
  const u = new URL(value, baseUrl + '/');
  if (u.protocol !== 'https:' || u.origin !== base.origin || u.username || u.password) {
    throw new Error('Refusing a URL outside the configured Moodle HTTPS origin');
  }
  const root = base.pathname.replace(/\/+$/, '') + '/';
  if (!u.pathname.startsWith(root) || /%(?:2f|5c|00|25(?:2e|2f|5c))/i.test(u.pathname)) {
    throw new Error('Refusing a path outside the Moodle installation');
  }
  if (fileOnly && !/^(?:webservice\/)?pluginfile\.php(?:\/|$)/.test(u.pathname.slice(root.length))) {
    throw new Error('Expected a Moodle pluginfile URL');
  }
  u.hash = '';
  return u;
}

export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  absorb(setCookie) {
    for (const line of setCookie || []) {
      const pair = String(line).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  get(name) {
    return this.cookies.get(name);
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  clear() {
    this.cookies.clear();
  }
}

// Optional offline chain completion. Only accept one intermediate signed
// directly by an existing Node root. Never import certificates from the peer.
function siteChain(hostname) {
  if (!/^[a-z0-9.-]+$/.test(hostname)) return undefined;
  let pem;
  try {
    pem = readFileSync(path.join(SECRETS_DIR, 'issuer-' + hostname + '.pem'));
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  const cert = new X509Certificate(pem);
  const roots = tls.getCACertificates?.('default') ?? tls.rootCertificates;
  if (!cert.ca || cert.subject === cert.issuer || !roots.some((raw) => {
    const root = new X509Certificate(raw);
    return root.ca && root.subject === root.issuer && cert.checkIssued(root) && cert.verify(root.publicKey);
  })) {
    throw new Error('Configured intermediate must be signed by a trusted root');
  }
  return [...roots, cert.toString()];
}

function rawRequest({ url, method, headers, body, timeout, localAddress, stream, ca }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        localAddress: localAddress || undefined,
        rejectUnauthorized: true,
        ca,
        // Keep connections short-lived: the tunnel can change under us.
        agent: false,
        servername: u.hostname,
      },
      (res) => {
        if (stream && res.statusCode === 200) {
          // Keep early socket failures handled while the destination is being opened.
          res.on('error', () => {});
          resolve({ status: res.statusCode, headers: res.headers, body: res });
          return;
        }
        let bytes = 0;
        const chunks = [];
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > 32 * 1024 * 1024) res.destroy(new Error('API response exceeds 32 MiB'));
          else chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.setTimeout(timeout, () => {
      const err = new Error(`request timeout after ${timeout}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export class HttpClient {
  constructor({ baseUrl = DEFAULT_BASE } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    if (!this.baseUrl) throw new Error(MISSING_SITE);
    this.jar = new CookieJar();
    this.localAddress = detectLocalAddress();
    const base = new URL(this.baseUrl);
    if (base.search || base.hash) throw new Error('Expected a Moodle site root');
    checkedUrl(this.baseUrl + '/', this.baseUrl);
    this.ca = siteChain(base.hostname);
  }

  url(pathOrUrl) {
    return /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : this.baseUrl + pathOrUrl;
  }

  async #follow(url, { method, headers, body, timeout, maxRedirects, stream }) {
    let current = url;
    let curMethod = method;
    let curBody = body;
    let curHeaders = { ...headers };

    for (let hop = 0; hop <= maxRedirects; hop++) {
      current = checkedUrl(current, this.baseUrl, stream).href;
      const sendHeaders = { ...curHeaders };
      if (this.jar.cookies.size) sendHeaders.Cookie = this.jar.header();
      if (curBody) sendHeaders['Content-Length'] = Buffer.byteLength(curBody);

      const res = await rawRequest({
        url: current,
        method: curMethod,
        headers: sendHeaders,
        body: curBody,
        timeout,
        localAddress: this.localAddress,
        ca: this.ca,
        stream,
      });
      this.jar.absorb(res.headers['set-cookie']);
      log(curMethod, current, '->', res.status);

      if (REDIRECTS.has(res.status) && res.headers.location) {
        current = new URL(res.headers.location, current).toString();
        // Moodle answers the login POST with 303 See Other -> GET.
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
          curMethod = 'GET';
          curBody = null;
          curHeaders = { ...curHeaders };
          delete curHeaders['Content-Type'];
        }
        continue;
      }
      return { status: res.status, headers: res.headers, body: res.body, url: current };
    }
    throw new Error('too many redirects');
  }

  async request(pathOrUrl, opts = {}) {
    const {
      method = 'GET',
      headers = {},
      body = null,
      timeout = 45000,
      maxRedirects = 6,
      retries = 1,
      fallback = true,
      stream = false,
    } = opts;

    const tries = [];
    if (this.localAddress) tries.push(this.localAddress);
    if (fallback && !tries.includes(null)) tries.push(null);
    if (tries.length === 0) tries.push(null);

    let lastError;
    for (const candidate of tries) {
      this.localAddress = candidate;
      for (let attempt = 0; attempt <= retries; ) {
        try {
          return await this.#follow(this.url(pathOrUrl), {
            method,
            headers,
            body,
            timeout,
            maxRedirects,
            stream,
          });
        } catch (err) {
          lastError = err;
          log('attempt failed', `bind=${candidate || 'none'}`, err.code || err.message);
          if (!['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(err.code)) {
            if (TLS_VERIFY_ERRORS.has(err.code)) throw new Error('Cannot verify the TLS certificate of ' + new URL(this.baseUrl).host, { cause: err });
            throw err;
          }
          attempt++;
          if (attempt <= retries) await new Promise((r) => setTimeout(r, 400 * attempt));
        }
      }
    }

    throw new Error('Cannot reach ' + new URL(this.baseUrl).host + ' (' + lastError.code + ')', { cause: lastError });
  }

  async getText(pathOrUrl, opts = {}) {
    const res = await this.request(pathOrUrl, { ...opts, method: 'GET' });
    return { ...res, text: res.body.toString('utf8') };
  }

  async postForm(pathOrUrl, fields, opts = {}) {
    const body = new URLSearchParams(fields).toString();
    return this.request(pathOrUrl, {
      ...opts,
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(opts.headers || {}),
      },
    });
  }
}
