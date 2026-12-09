// Yahoo OAuth 2.0 and Fantasy API calls, shared by the functions in api/.
import { SESSION_COOKIE, clearCookie, cookie, readCookies, seal, unseal } from './session.js';

export const AUTHORIZE_URL = 'https://api.login.yahoo.com/oauth2/request_auth';
const TOKEN_URL = 'https://api.login.yahoo.com/oauth2/get_token';
const API = 'https://fantasysports.yahooapis.com/fantasy/v2';
const SESSION_DAYS = 30;

export function config() {
  const { YAHOO_CLIENT_ID: id, YAHOO_CLIENT_SECRET: secret, YAHOO_REDIRECT_URI: redirect, SESSION_SECRET: session } = process.env;
  if (!id || !secret || !redirect || !session) throw new Error('Yahoo sign-in is not configured on the server.');
  return { id, secret, redirect, session };
}

const basic = ({ id, secret }) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

async function tokenRequest(cfg, params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basic(cfg), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  if (!res.ok) throw new Error(`Yahoo token request failed (HTTP ${res.status}).`);
  const t = await res.json();
  return { at: t.access_token, rt: t.refresh_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 };
}

export const exchangeCode = (cfg, code) => tokenRequest(cfg, { grant_type: 'authorization_code', code, redirect_uri: cfg.redirect });

export const sessionCookie = (cfg, tokens) => cookie(SESSION_COOKIE, seal(tokens, cfg.session), { maxAge: SESSION_DAYS * 86400 });

export const json = (data, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
});

export class NotSignedIn extends Error {}
// Signed in, but the token may not read fantasy data (the app lacks the
// Fantasy Sports permission, or the token was granted without it).
export class NoFantasyAccess extends Error {}

// Reads the session, refreshing the access token if it is about to expire.
// Returns { tokens, setCookie } where setCookie is a refreshed cookie or null.
export async function session(request, cfg) {
  const tokens = unseal(readCookies(request)[SESSION_COOKIE] ?? '', cfg.session);
  if (!tokens?.rt) throw new NotSignedIn();
  if (tokens.exp - Date.now() > 60_000) return { tokens, setCookie: null };
  try {
    const fresh = await tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: tokens.rt, redirect_uri: cfg.redirect });
    fresh.rt ??= tokens.rt; // Yahoo may or may not issue a new refresh token
    return { tokens: fresh, setCookie: sessionCookie(cfg, fresh) };
  } catch {
    throw new NotSignedIn(); // revoked or expired: sign in again
  }
}

// Yahoo rate-limits the API (agreement §2.c.v). A 429 or 503 is retried a few
// times with exponential backoff and jitter, honouring Retry-After when sent.
// Worst case: 2 waits of at most 2 seconds each.
// Kept short: the waits must fit well inside a serverless function's time limit.
export const RETRY = { tries: 2, baseMs: 500, maxMs: 2000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function backoffMs(attempt, retryAfter, { baseMs, maxMs } = RETRY, rand = Math.random) {
  const after = retryAfter == null || retryAfter === '' ? NaN : Number(retryAfter);
  if (Number.isFinite(after) && after >= 0) return Math.min(after * 1000, maxMs);
  return Math.min(baseMs * 2 ** attempt, maxMs) * (0.5 + rand() / 2);
}

export async function api(tokens, path, { retry = RETRY, wait = sleep } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${API}/${path}${sep}format=json`, { headers: { Authorization: `Bearer ${tokens.at}` } });
    if ((res.status !== 429 && res.status !== 503) || attempt >= retry.tries) break;
    await wait(backoffMs(attempt, res.headers.get('retry-after'), retry));
  }
  if (res.status === 429) {
    const err = new Error('Yahoo is busy right now. Try the import again in a minute.');
    err.status = 429;
    throw err;
  }
  if (res.status === 401) throw new NotSignedIn();
  if (!res.ok) {
    // Yahoo explains refusals in the body (XML or JSON); keep a short copy for the logs.
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    console.error(`Yahoo API ${path.split('?')[0]} → HTTP ${res.status}: ${detail}`);
    if (res.status === 403) throw new NoFantasyAccess(detail);
    throw new Error(`Yahoo API ${path.split('?')[0]} → HTTP ${res.status}`);
  }
  return res.json();
}

// Wraps a handler: config + session, uniform errors, refreshed cookie passed on.
export function withYahoo(handler) {
  return async (request) => {
    let cfg;
    try {
      cfg = config();
    } catch (err) {
      return json({ error: 'not_configured', message: err.message }, { status: 503 });
    }
    try {
      const { tokens, setCookie } = await session(request, cfg);
      const data = await handler({ request, tokens, url: new URL(request.url) });
      return json(data, { headers: setCookie ? { 'Set-Cookie': setCookie } : {} });
    } catch (err) {
      if (err instanceof NotSignedIn) return json({ error: 'not_signed_in' }, { status: 401 });
      // Forget a token that can't read fantasy data, so the next import signs in afresh.
      if (err instanceof NoFantasyAccess) {
        return json({ error: 'no_fantasy_access' }, { status: 403, headers: { 'Set-Cookie': clearCookie(SESSION_COOKIE) } });
      }
      if (err.status === 400) return json({ error: 'bad_request', message: err.message }, { status: 400 });
      if (err.status === 429) return json({ error: 'rate_limited', message: err.message }, { status: 429 });
      console.error(err);
      return json({ error: 'yahoo_error', message: err.message }, { status: 502 });
    }
  };
}

export function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

// Yahoo league keys look like 466.l.12345.
export const LEAGUE_KEY = /^\d+\.l\.\d+$/;
