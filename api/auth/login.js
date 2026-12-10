// Starts Yahoo sign-in: remembers a random state in a short-lived cookie (CSRF
// protection) and sends the browser to Yahoo's consent page.
import { STATE_COOKIE, cookie, randomState } from '../../server/session.js';
import { AUTHORIZE_URL, config } from '../../server/yahoo.js';

export function GET() {
  let cfg;
  try {
    cfg = config();
  } catch {
    return new Response(null, { status: 302, headers: { Location: '/?yahoo=not_configured' } });
  }
  const state = randomState();
  const url = new URL(AUTHORIZE_URL);
  // fspt-r: read-only Fantasy Sports. Named explicitly so the token can read leagues.
  url.search = new URLSearchParams({ client_id: cfg.id, redirect_uri: cfg.redirect, response_type: 'code', scope: 'fspt-r', state, language: 'en-us' });
  return new Response(null, {
    status: 302,
    headers: { Location: url.toString(), 'Set-Cookie': cookie(STATE_COOKIE, state, { maxAge: 600 }), 'Cache-Control': 'no-store' },
  });
}
