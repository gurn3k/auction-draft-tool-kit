// Yahoo sends the browser back here with ?code&state. Check the state, swap the
// code for tokens, seal them into the session cookie and return to the app.
import { STATE_COOKIE, clearCookie, readCookies, safeEqual } from '../../server/session.js';
import { config, exchangeCode, sessionCookie } from '../../server/yahoo.js';

const back = (status, cookies = [], reason = '') => {
  const q = new URLSearchParams({ yahoo: status, ...(reason ? { reason } : {}) });
  const headers = new Headers({ Location: `/?${q}`, 'Cache-Control': 'no-store' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers });
};

export async function GET(request) {
  const url = new URL(request.url);
  const expected = readCookies(request)[STATE_COOKIE];
  const clearState = clearCookie(STATE_COOKIE);
  // Yahoo reports refusals as ?error=… (access_denied when the user says no).
  const error = url.searchParams.get('error');
  if (error) {
    const reason = error.replace(/[^a-z_]/gi, '').slice(0, 40);
    return back(reason === 'access_denied' ? 'denied' : 'refused', [clearState], reason);
  }
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state || !expected || !safeEqual(state, expected)) return back('bad_state', [clearState]);
  try {
    const cfg = config();
    const tokens = await exchangeCode(cfg, code);
    return back('connected', [clearState, sessionCookie(cfg, tokens)]);
  } catch (err) {
    console.error(err);
    return back('failed', [clearState]);
  }
}
