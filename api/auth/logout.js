// Forgets the Yahoo session in this browser. (Revoking the app's access entirely
// is done from the user's Yahoo account settings.)
import { SESSION_COOKIE, clearCookie } from '../../server/session.js';

export function POST() {
  return new Response(null, { status: 204, headers: { 'Set-Cookie': clearCookie(SESSION_COOKIE), 'Cache-Control': 'no-store' } });
}
