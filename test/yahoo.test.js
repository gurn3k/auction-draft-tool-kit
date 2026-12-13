import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { list, obj, parseLeague, parseLeagues } from '../server/yahoo-parse.js';
import { SESSION_COOKIE, STATE_COOKIE, seal, unseal } from '../server/session.js';
import { leagueFromYahoo } from '../site/lib/yahoo.js';
import { CATEGORIES, YAHOO_DEFAULTS, valuePlayers } from '../site/lib/valuation.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/yahoo/${name}.json`, import.meta.url), 'utf8'));
const SECRET = 'test-secret-that-is-at-least-32-characters-long';

// ---------- parsing Yahoo's JSON ----------
test('obj merges fragments and list reads numbered collections', () => {
  assert.deepEqual(obj([[{ a: 1 }, [], { b: 2 }], { c: 3 }]), { a: 1, b: 2, c: 3 });
  assert.deepEqual(list({ 1: { x: 'b' }, 0: { x: 'a' }, count: 2 }, 'x'), ['a', 'b']);
  assert.deepEqual(list([{ x: 1 }, { y: 2 }], 'x'), [1]);
  assert.deepEqual(list(undefined, 'x'), []);
});

test('leagues: only the latest NBA season', () => {
  const leagues = parseLeagues(fixture('leagues'));
  assert.deepEqual(leagues.map((l) => l.key), ['466.l.12345', '466.l.67890']);
  assert.deepEqual(leagues[0], {
    key: '466.l.12345', name: 'Office Auction', teams: 12, season: '2026', draftStatus: 'predraft', scoring: 'head',
    url: 'https://basketball.fantasysports.yahoo.com/nba/12345',
  });
});

test('leagues: a user with no NBA leagues gets an empty list', () => {
  assert.deepEqual(parseLeagues({ fantasy_content: { users: { 0: { user: [{ guid: 'x' }, { games: { count: 0 } }] }, count: 1 } } }), []);
});

test('league settings: roster spots without IL, categories, budget, teams', () => {
  const l = parseLeague(fixture('league'));
  assert.equal(l.rosterSize, 13, 'PG SG G SF PF F C×2 Util×2 BN×3; IL and IL+ excluded');
  assert.deepEqual(l.categories, ['fg', 'ft', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk']);
  assert.deepEqual(l.unsupported, ['DD'], 'display-only FGM/A and FTM/A are skipped, DD is unsupported');
  assert.equal(l.budget, 250);
  assert.equal(l.isAuction, true);
  assert.deepEqual(l.teams.map((t) => [t.id, t.name, t.mine]), [[1, "Gurn's Grinders", true], [2, 'Dunk Tank', false], [3, 'Brick City', false]]);
});

// ---------- league → app settings ----------
test('an imported league sets teams, budget, roster, categories and my team', () => {
  const r = leagueFromYahoo(parseLeague(fixture('league')));
  assert.deepEqual(r.league, { teams: 3, budget: 250, rosterSize: 13, minGames: YAHOO_DEFAULTS.minGames, categories: ['fg', 'ft', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk'] });
  assert.deepEqual(r.teamNames, ["Gurn's Grinders", 'Dunk Tank', 'Brick City']);
  assert.equal(r.myTeam, 0);
  assert.equal(r.teamIndex['466.l.12345.t.2'], 1);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /DD/);
});

test('a missing budget, snake draft or points league is warned about', () => {
  const y = { ...parseLeague(fixture('league')), budget: null, isAuction: false, scoring: 'point', unsupported: [] };
  const r = leagueFromYahoo(y, { ...YAHOO_DEFAULTS, budget: 180 });
  assert.equal(r.league.budget, 180, 'keeps the budget already entered');
  assert.equal(r.warnings.length, 3);
});

test('valuing with the league’s categories leaves the others out', () => {
  const data = JSON.parse(readFileSync(new URL('../site/data/players.json', import.meta.url), 'utf8'));
  const eight = CATEGORIES.filter((c) => c.key !== 'tov');
  const v = valuePlayers(data.players, YAHOO_DEFAULTS, { categories: eight });
  assert.deepEqual(Object.keys(v[0].z), eight.map((c) => c.key));
  assert.ok(Math.abs(v.reduce((a, p) => a + p.value, 0) - 2400) < 1e-6);
});

// ---------- session cookie ----------
test('sealed sessions round-trip and reject tampering or the wrong key', () => {
  const token = seal({ at: 'a', rt: 'r', exp: 1 }, SECRET);
  assert.deepEqual(unseal(token, SECRET), { at: 'a', rt: 'r', exp: 1 });
  // Flip one real byte (IV, tag and body each), not the last base64 characters:
  // those can be padding bits, which decode to the same bytes (a flaky test, 2026-12-09).
  for (const at of [0, 12, 28]) {
    const raw = Buffer.from(token, 'base64url');
    raw[at] ^= 0x01;
    assert.equal(unseal(raw.toString('base64url'), SECRET), null, `byte ${at} flipped`);
  }
  assert.equal(unseal(token, `${SECRET}-other`), null);
  assert.equal(unseal('', SECRET), null);
  assert.throws(() => seal({}, 'short'), /SESSION_SECRET/);
});

// ---------- handlers (fetch to Yahoo is stubbed) ----------
const ENV = { YAHOO_CLIENT_ID: 'cid', YAHOO_CLIENT_SECRET: 'csecret', YAHOO_REDIRECT_URI: 'https://app.example/api/auth/callback', SESSION_SECRET: SECRET };
let realFetch;
beforeEach(() => { Object.assign(process.env, ENV); realFetch = globalThis.fetch; });
afterEach(() => { for (const k of Object.keys(ENV)) delete process.env[k]; globalThis.fetch = realFetch; });

const setCookies = (res) => res.headers.getSetCookie();

test('login redirects to Yahoo with a state that is also set as a cookie', async () => {
  const { GET } = await import('../api/auth/login.js');
  const res = GET();
  const to = new URL(res.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://api.login.yahoo.com/oauth2/request_auth');
  assert.equal(to.searchParams.get('client_id'), 'cid');
  assert.equal(to.searchParams.get('redirect_uri'), ENV.YAHOO_REDIRECT_URI);
  assert.equal(to.searchParams.get('scope'), 'fspt-r', 'asks for read-only Fantasy Sports access');
  const state = to.searchParams.get('state');
  assert.ok(setCookies(res).some((c) => c.startsWith(`${STATE_COOKIE}=${state};`) && /HttpOnly/.test(c) && /Secure/.test(c)));
});

test('callback refuses a missing or mismatched state', async () => {
  const { GET } = await import('../api/auth/callback.js');
  const req = new Request('https://app.example/api/auth/callback?code=c&state=evil', { headers: { cookie: `${STATE_COOKIE}=good` } });
  const res = await GET(req);
  assert.equal(res.headers.get('location'), '/?yahoo=bad_state');
  assert.ok(!setCookies(res).some((c) => c.startsWith(`${SESSION_COOKIE}=`) && !/Max-Age=0/.test(c)));
});

test('callback passes on why Yahoo refused', async () => {
  const { GET } = await import('../api/auth/callback.js');
  const at = (q) => GET(new Request(`https://app.example/api/auth/callback?${q}`)).then((r) => r.headers.get('location'));
  assert.equal(await at('error=access_denied'), '/?yahoo=denied&reason=access_denied');
  assert.equal(await at('error=invalid_scope'), '/?yahoo=refused&reason=invalid_scope');
});

test('callback swaps the code for tokens and seals them into the session cookie', async () => {
  const { GET } = await import('../api/auth/callback.js');
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://api.login.yahoo.com/oauth2/get_token');
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from('cid:csecret').toString('base64')}`);
    assert.equal(new URLSearchParams(init.body).get('code'), 'c');
    return Response.json({ access_token: 'yahoo-access-token-plaintext', refresh_token: 'RT', expires_in: 3600 });
  };
  const req = new Request('https://app.example/api/auth/callback?code=c&state=s1', { headers: { cookie: `${STATE_COOKIE}=s1` } });
  const res = await GET(req);
  assert.equal(res.headers.get('location'), '/?yahoo=connected');
  const sessionSet = setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  const sealed = decodeURIComponent(sessionSet.split(';')[0].split('=')[1]);
  const tokens = unseal(sealed, SECRET);
  assert.deepEqual([tokens.at, tokens.rt], ['yahoo-access-token-plaintext', 'RT']);
  assert.ok(!sessionSet.includes('yahoo-access-token'), 'tokens are not readable in the cookie');
});

test('API calls without a session return 401, and refresh an expiring token', async () => {
  const { GET } = await import('../api/yahoo/leagues.js');
  assert.equal((await GET(new Request('https://app.example/api/yahoo/leagues'))).status, 401);

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('get_token')) return Response.json({ access_token: 'AT2', expires_in: 3600 });
    return Response.json(fixture('leagues'));
  };
  const expiring = seal({ at: 'AT1', rt: 'RT', exp: Date.now() + 1000 }, SECRET);
  const res = await GET(new Request('https://app.example/api/yahoo/leagues', { headers: { cookie: `${SESSION_COOKIE}=${expiring}` } }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).leagues.length, 2);
  assert.match(calls[0], /get_token/);
  assert.match(calls[1], /games;game_codes=nba\/leagues\?format=json$/);
  const refreshed = unseal(decodeURIComponent(setCookies(res)[0].split(';')[0].split('=')[1]), SECRET);
  assert.deepEqual([refreshed.at, refreshed.rt], ['AT2', 'RT'], 'keeps the refresh token when Yahoo sends no new one');
});

test('a 403 from Yahoo clears the session so the next import signs in afresh', async () => {
  const { GET } = await import('../api/yahoo/leagues.js');
  globalThis.fetch = async () => new Response('<error><description>Forbidden</description></error>', { status: 403 });
  const live = seal({ at: 'AT', rt: 'RT', exp: Date.now() + 3600_000 }, SECRET);
  const res = await GET(new Request('https://app.example/api/yahoo/leagues', { headers: { cookie: `${SESSION_COOKIE}=${live}` } }));
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'no_fantasy_access');
  assert.ok(setCookies(res).some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(c)));
});

test('without server configuration the API says so rather than failing', async () => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  const { GET } = await import('../api/yahoo/leagues.js');
  const res = await GET(new Request('https://app.example/api/yahoo/leagues'));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'not_configured');
});

// ---------- staying within the Yahoo agreement (ADR 0014) ----------
test('rate limits: backoff doubles, is capped, and honours Retry-After', async () => {
  const { backoffMs } = await import('../server/yahoo.js');
  const cfg = { baseMs: 500, maxMs: 4000 };
  const mid = () => 1; // no jitter: the top of the range
  assert.equal(backoffMs(0, null, cfg, mid), 500);
  assert.equal(backoffMs(2, null, cfg, mid), 2000);
  assert.equal(backoffMs(5, null, cfg, mid), 4000);
  assert.equal(backoffMs(0, '2', cfg, mid), 2000);
  assert.equal(backoffMs(0, '60', cfg, mid), 4000, 'a long Retry-After is capped; the user is told to retry instead');
});

test('a 429 from Yahoo is retried, then reported as rate_limited', async () => {
  const { api } = await import('../server/yahoo.js');
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 429 }); };
  const waits = [];
  await assert.rejects(api({ at: 'AT' }, 'league/1.l.2', { retry: { tries: 2, baseMs: 1, maxMs: 1 }, wait: async (ms) => { waits.push(ms); } }), (err) => err.status === 429);
  assert.equal(calls, 3, 'first try plus two retries');
  assert.equal(waits.length, 2);

  calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? new Response('', { status: 503 }) : Response.json({ ok: true }));
  assert.deepEqual(await api({ at: 'AT' }, 'x', { wait: async () => {} }), { ok: true });
  assert.equal(calls, 2);
});

test('every Yahoo response is marked no-store, so nothing caches Yahoo data', async () => {
  const { GET } = await import('../api/yahoo/league.js');
  globalThis.fetch = async () => Response.json(fixture('league'));
  const live = seal({ at: 'AT', rt: 'RT', exp: Date.now() + 3600_000 }, SECRET);
  const res = await GET(new Request('https://app.example/api/yahoo/league?key=466.l.12345', { headers: { cookie: `${SESSION_COOKIE}=${live}` } }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await GET(new Request('https://app.example/api/yahoo/league?key=../../evil', { headers: { cookie: `${SESSION_COOKIE}=${live}` } }))).status, 400);
});

test('no draft-results endpoint ships: live sync waits for Yahoo to approve that data', () => {
  assert.throws(() => readFileSync(new URL('../api/yahoo/draft.js', import.meta.url)), { code: 'ENOENT' });
});


test('a league outside the app’s limits is refused with the reason, not imported', () => {
  const base = parseLeague(fixture('league'));
  const teams = (n) => Array.from({ length: n }, (_, i) => ({ key: `466.l.1.t.${i + 1}`, id: i + 1, name: `T${i + 1}`, mine: i === 0 }));
  assert.equal(leagueFromYahoo(base).problem, null, 'the normal fixture imports');
  assert.match(leagueFromYahoo({ ...base, teams: teams(30), numTeams: 30 }).problem.message, /Teams must be/);
  assert.match(leagueFromYahoo({ ...base, teams: [], numTeams: null }).problem.message, /Teams must be/);
  assert.match(leagueFromYahoo({ ...base, rosterSize: 40 }).problem.message, /Roster spots must be/);
  assert.match(leagueFromYahoo({ ...base, budget: 5 }).problem.message, /Budget per team/);
});

// ---------- independent review findings (2026-12-09) ----------
test('a dead sign-in clears the cookie, so the next Connect goes back to Yahoo', async () => {
  const { GET } = await import('../api/yahoo/leagues.js');
  const live = seal({ at: 'AT', rt: 'RT', exp: Date.now() + 3600_000 }, SECRET);
  globalThis.fetch = async () => new Response('', { status: 401 });
  const res = await GET(new Request('https://app.example/api/yahoo/leagues', { headers: { cookie: `${SESSION_COOKIE}=${live}` } }));
  assert.equal(res.status, 401);
  assert.ok(setCookies(res).some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(c)), 'API 401 clears the session');

  const expiring = seal({ at: 'AT', rt: 'RT', exp: Date.now() + 1000 }, SECRET);
  globalThis.fetch = async () => new Response('', { status: 400 }); // refresh refused
  const res2 = await GET(new Request('https://app.example/api/yahoo/leagues', { headers: { cookie: `${SESSION_COOKIE}=${expiring}` } }));
  assert.equal(res2.status, 401);
  assert.ok(setCookies(res2).some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(c)), 'failed refresh clears the session');
});

test('rate limits: a long Retry-After is honoured by stopping, and HTTP 999 counts as throttling', async () => {
  const { api } = await import('../server/yahoo.js');
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': '60' } }); };
  await assert.rejects(api({ at: 'AT' }, 'x', { wait: async () => assert.fail('must not wait past Retry-After') }), (err) => err.status === 429 && /60 seconds/.test(err.message));
  assert.equal(calls, 1, 'no retry inside a longer Retry-After');

  calls = 0;
  // Response() can't hold a status outside 200-599, so 999 is a plain stand-in.
  const yahoo999 = { status: 999, ok: false, headers: new Headers(), text: async () => '' };
  globalThis.fetch = async () => (++calls === 1 ? yahoo999 : Response.json({ ok: true }));
  assert.deepEqual(await api({ at: 'AT' }, 'x', { wait: async () => {} }), { ok: true });
  assert.equal(calls, 2, '999 is retried like 429');
});

test('team names: an empty team list or a missing name still gives one named team per seat', () => {
  const base = parseLeague(fixture('league'));
  const r = leagueFromYahoo({ ...base, teams: [], numTeams: 12 });
  assert.equal(r.problem, null);
  assert.equal(r.teamNames.length, 12);
  assert.ok(r.teamNames.every((n) => typeof n === 'string' && n));
  const noName = leagueFromYahoo({ ...base, teams: base.teams.map((t, i) => (i === 1 ? { ...t, name: undefined } : t)) });
  assert.equal(noName.teamNames[1], 'Team 2');
});

test('my team is only marked when the user really owns one', () => {
  const base = parseLeague(fixture('league'));
  assert.equal(leagueFromYahoo(base).ownsTeam, true);
  assert.equal(leagueFromYahoo({ ...base, teams: base.teams.map((t) => ({ ...t, mine: false })) }).ownsTeam, false);
});

test('no draft-results call anywhere in the server code', () => {
  for (const dir of ['../api/auth/', '../api/yahoo/', '../server/']) {
    for (const f of readdirSync(new URL(dir, import.meta.url))) {
      assert.doesNotMatch(readFileSync(new URL(dir + f, import.meta.url), 'utf8'), /draftresults|draft_results/i, `${dir}${f}`);
    }
  }
});

// ---------- second review (2026-12-10) ----------
test('only numbers the user typed are kept as edits: never categories, never Yahoo’s values', async () => {
  const { userEdits } = await import('../site/lib/yahoo.js');
  const imported = { teams: 12, budget: 200, rosterSize: 13, minGames: 15, categories: ['pts', 'reb', 'fg'] };
  assert.deepEqual(userEdits({ ...imported }, imported), {}, 'nothing changed');
  assert.deepEqual(userEdits({ ...imported, categories: ['fg', 'pts', 'reb'] }, imported), {}, 'reordered categories are not an edit');
  assert.deepEqual(userEdits({ ...imported, categories: null }, imported), {}, 'categories are never saved, null included');
  assert.deepEqual(userEdits({ ...imported, budget: 400, minGames: 10 }, imported), { budget: 400, minGames: 10 });
  assert.deepEqual(userEdits({ ...imported, teams: 10 }, imported), {}, 'a team-count change starts a new draft, so it is not carried');
  // Damaged edits read back from storage are cleaned to the same rules.
  assert.deepEqual(userEdits({ ...imported, ...{ budget: 'x', rosterSize: -3, categories: ['foo'], evil: 1 } }, imported), {});
});

test('a long Retry-After on a 503 also tells the user how long to wait', async () => {
  const { api } = await import('../server/yahoo.js');
  globalThis.fetch = async () => new Response('', { status: 503, headers: { 'retry-after': '30' } });
  await assert.rejects(api({ at: 'AT' }, 'x', { wait: async () => assert.fail('must not wait') }), (err) => err.status === 429 && /30 seconds/.test(err.message));
});

// ---------- third review (2026-12-10) ----------
test('a Yahoo outage during token refresh keeps the session; only a refused token signs out', async () => {
  const { GET } = await import('../api/yahoo/leagues.js');
  const expiring = seal({ at: 'AT', rt: 'RT', exp: Date.now() + 1000 }, SECRET);
  const req = () => new Request('https://app.example/api/yahoo/leagues', { headers: { cookie: `${SESSION_COOKIE}=${expiring}` } });
  globalThis.fetch = async () => new Response('', { status: 503 });
  const outage = await GET(req());
  assert.equal(outage.status, 502);
  assert.ok(!setCookies(outage).some((c) => c.startsWith(`${SESSION_COOKIE}=;`)), 'an outage does not clear the session');
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  assert.ok(!setCookies(await GET(req())).some((c) => c.startsWith(`${SESSION_COOKIE}=;`)), 'nor does a network error');
  globalThis.fetch = async () => new Response('', { status: 401 });
  assert.equal((await GET(req())).status, 401, 'a refused refresh token does sign out');
});
