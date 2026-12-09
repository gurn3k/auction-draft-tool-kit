// Whether this browser has a Yahoo session (without calling Yahoo).
import { SESSION_COOKIE, readCookies, unseal } from '../../server/session.js';
import { json } from '../../server/yahoo.js';

export function GET(request) {
  const secret = process.env.SESSION_SECRET;
  const configured = Boolean(process.env.YAHOO_CLIENT_ID && process.env.YAHOO_CLIENT_SECRET && process.env.YAHOO_REDIRECT_URI && secret);
  const signedIn = configured && Boolean(unseal(readCookies(request)[SESSION_COOKIE] ?? '', secret)?.rt);
  return json({ configured, signedIn });
}
