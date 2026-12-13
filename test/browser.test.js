// The page in a real browser: what a manager sees while logging picks.
// Uses Playwright when it is installed on the machine. It isn't a dependency of
// this repo, so without it (as in CI) these tests are skipped, and say so.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

let chromium = null;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch { /* not installed: skip */ }
const skip = chromium ? false : 'Playwright is not installed on this machine';

const root = fileURLToPath(new URL('..', import.meta.url));
const STORE = 'cap-drafter:v1';
let server;
let browser;
let base;

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}/`;
  server = spawn(process.execPath, ['scripts/serve.js'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('Serving') && resolve());
    server.on('exit', (code) => reject(new Error(`preview server exited (${code})`)));
  });
  // CHROME_PATH runs the tests on an installed Chrome instead of Playwright's own build.
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
});

after(async () => {
  await browser?.close();
  server?.kill();
});

// A fresh page. The first-visit guide is marked as seen so it doesn't cover the
// page, unless a test asks for a first visit. `storage` seeds a saved draft once.
async function open({ width = 1280, height = 900, storage, firstVisit = false, context: options = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...options });
  await context.addInitScript(({ s, store, first }) => {
    if (!first) localStorage.setItem('cap-drafter:help-seen', '1');
    if (s != null && !sessionStorage.getItem('seeded')) {
      localStorage.setItem(store, s);
      sessionStorage.setItem('seeded', '1');
    }
  }, { s: storage ?? null, store: STORE, first: firstVisit });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto(base);
  await page.waitForSelector('#players-body tr');
  return page;
}

async function logPick(page, name, price, team) {
  await page.fill('#log-player', name);
  await page.fill('#log-price', '');
  await page.type('#log-price', String(price));
  await page.selectOption('#log-team', String(team));
  await page.click('#log-form button[type=submit]');
  return page.textContent('#log-msg');
}

test('the Sold strip lists recent sales and nothing else', { skip }, async () => {
  const page = await open();
  assert.match(await logPick(page, 'Nikola Jokic', 70, 0), /to My team for \$70/);
  assert.deepEqual(await page.$$eval('#sold-strip > *', (xs) => xs.map((x) => x.textContent)), ['Sold', 'Nikola Jokic $70 My team']);
  for (const [i, name] of ['Victor Wembanyama', 'Shai Gilgeous-Alexander', 'Tyrese Maxey', 'Kawhi Leonard', 'Luka Doncic', 'Anthony Edwards'].entries()) {
    assert.match(await logPick(page, name, 5, i + 1), /for \$5/);
    assert.doesNotMatch(await page.textContent('#sold-strip'), /null|undefined/);
  }
  assert.match(await page.textContent('#sold-strip'), /\+1 more in Picks$/);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

// A saved draft in the shape the app writes, for seeding a page.
function savedDraft({ league = {}, picks = [], myValues = {}, teams } = {}) {
  const l = { teams: 12, budget: 200, rosterSize: 13, minGames: 15, categories: null, ...league };
  const names = teams ?? Array.from({ length: l.teams }, (_, i) => ({ name: i === 0 ? 'My team' : `Team ${i + 1}` }));
  return JSON.stringify({ league: l, draft: { teams: names, myTeam: 0, picks }, source: 'bundled', csv: null, myValues, sort: { key: 'live', dir: -1 }, fit: true, showDrafted: false, tab: 'me', minGames15: true });
}
const columnTotal = (page, cls) => page.$$eval(`#players-body td.${cls}`, (xs) => xs.reduce((a, x) => a + (Number((x.firstChild?.textContent ?? '').replace(/[$,]/g, '')) || 0), 0));

test('the Value column adds up to the league money, and My values that no longer fit are scaled and say so', { skip }, async () => {
  let page = await open();
  assert.equal(await columnTotal(page, 'val'), 2400);
  assert.match(await logPick(page, 'Nikola Jokic', 80, 3), /for \$80/);
  assert.equal(await columnTotal(page, 'live'), 2320);
  // Ten values of $150, set in a $200 league, then the budget drops to $100.
  const top = await page.$$eval('#players-body tr[data-id]', (xs) => xs.slice(0, 10).map((x) => x.dataset.id));
  await page.context().close();
  page = await open({ storage: savedDraft({ league: { budget: 100 }, myValues: Object.fromEntries(top.map((id) => [id, 150])) }) });
  assert.equal(await columnTotal(page, 'val'), 1200);
  await page.click(`#players-body tr[data-id="${top[0]}"] td.player`);
  assert.match(await page.textContent('#b-note'), /Your \$150 is lowered to \$\d+ so the prices add up to the league’s money\./);
  assert.equal(await page.inputValue('#my-value'), '150');
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

// Types into a League setup box and leaves it, as a person would.
async function setField(page, name, value) {
  await page.fill(`#setup-form [name=${name}]`, String(value));
  await page.press(`#setup-form [name=${name}]`, 'Tab');
}

test('League setup refuses settings it cannot use, says why, and keeps the last good ones', { skip }, async () => {
  const page = await open();
  const summary = () => page.textContent('#setup-sum');
  assert.equal(await page.textContent('#setup-msg'), '');
  await setField(page, 'teams', 30);
  assert.match(await page.textContent('#setup-msg'), /Teams must be a whole number from 2 to 20/);
  assert.equal(await page.getAttribute('[name=teams]', 'aria-invalid'), 'true');
  assert.match(await summary(), /12 teams/);
  await setField(page, 'teams', 2);
  assert.equal(await page.textContent('#setup-msg'), '');
  assert.match(await summary(), /2 teams/);
  await setField(page, 'minGames', '1e1');
  assert.match(await page.textContent('#setup-msg'), /Minimum games must be a whole number/);
  await setField(page, 'minGames', 15);
  await setField(page, 'budget', 1);
  assert.match(await page.textContent('#setup-msg'), /Budget per team must be a whole number from \$13 to \$2,000/);
  assert.match(await summary(), /\$200 budget/);
  assert.doesNotMatch(await page.textContent('#t-max'), /-/);
  // With a pick logged, the budget can't fall below what that team needs.
  await setField(page, 'budget', 200);
  assert.match(await logPick(page, 'Nikola Jokic', 150, 1), /for \$150/);
  await setField(page, 'budget', 100);
  assert.match(await page.textContent('#setup-msg'), /Team 2 has already spent \$150 and has 12 spots to fill, so the budget can’t go below \$162/);
  assert.match(await summary(), /\$200 budget/);
  await setField(page, 'budget', 162);
  assert.equal(await page.textContent('#setup-msg'), '');
  assert.match(await summary(), /\$162 budget/);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('typed prices, budgets and My values are read as whole dollars or refused out loud, never misread', { skip }, async () => {
  const page = await open();
  const typePrice = (text) => logPick(page, 'Tyrese Maxey', text, 2);
  assert.match(await typePrice('0,5'), /whole dollars, and “0,5” has cents/);
  assert.match(await typePrice('12,5'), /“12,5” has cents/);
  assert.match(await typePrice('1.200'), /could be \$1,200 or \$1\.20/);
  assert.match(await typePrice('1,200'), /can bid at most \$188/, '1,200 is read as $1,200');
  assert.match(await typePrice('-5'), /at least \$1/);
  assert.match(await typePrice('lots'), /isn’t an amount/);
  assert.equal(await page.textContent('#pick-count'), '', 'nothing logged so far');
  assert.match(await typePrice('$56'), /Tyrese Maxey to Team 3 for \$56/);

  // The budget box reads money the same way.
  await page.fill('#setup-form [name=budget]', '2,5');
  await page.press('#setup-form [name=budget]', 'Tab');
  assert.match(await page.textContent('#setup-msg'), /Budget per team: .*“2,5” has cents/);
  assert.match(await page.textContent('#setup-sum'), /\$200 budget/);
  await page.fill('#setup-form [name=budget]', '1,000');
  await page.press('#setup-form [name=budget]', 'Tab');
  assert.match(await page.textContent('#setup-sum'), /\$1,000 budget/);

  // So do My values, on the board and on the card.
  const cell = '#players-body tr[data-id]:not(.drafted) td.val[data-edit]';
  const id = await page.$eval(cell, (td) => td.closest('tr').dataset.id);
  await page.click(cell);
  await page.keyboard.type('1,5');
  await page.keyboard.press('Enter');
  assert.match(await page.textContent('#log-msg'), /My value: .*“1,5” has cents/);
  assert.equal(await page.$eval(`tr[data-id="${id}"] td.val`, (td) => td.classList.contains('mine')), false);
  await page.keyboard.press('Escape');
  await page.click(`tr[data-id="${id}"] td.player`);
  await page.fill('#my-value', '1.200');
  await page.press('#my-value', 'Enter');
  assert.match(await page.textContent('#log-msg'), /My value: .*could be \$1,200 or \$1\.20/);
  await page.fill('#my-value', '$40');
  await page.press('#my-value', 'Enter');
  assert.match(await page.textContent('#log-msg'), /to \$40/);
  assert.equal(await page.textContent('#b-value'), '$40');
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('two rookies logged by non-Latin names are two players, not one, and markup stays text', { skip }, async () => {
  const page = await open();
  for (const name of ['Ли Вэй', '김민수', '<b>Bold</b> & Co']) {
    assert.match(await logPick(page, name, 3, 1), /isn’t in the player data/);
    assert.match(await logPick(page, name, 3, 1), /logged by name only/, name);
  }
  await page.click('#tab-picks');
  assert.deepEqual(await page.$$eval('#panel-picks li > span:first-child', (xs) => xs.map((x) => x.textContent)),
    ['3. <b>Bold</b> & Co → Team 2', '2. 김민수 → Team 2', '1. Ли Вэй → Team 2']);
  assert.equal(await page.$$eval('#panel-picks b, #sold-strip b', (xs) => xs.filter((x) => x.textContent === 'Bold').length), 0);
  // The same name twice is still one player.
  await logPick(page, '김민수', 3, 2);
  assert.match(await logPick(page, '김민수', 3, 2), /already been drafted/);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('a damaged save starts a fresh draft and says so, instead of a blank page, and a sound one comes back', { skip }, async () => {
  const teams2 = [{ name: 'Mine' }, { name: 'Theirs' }];
  const damaged = [
    '{not json',
    '{"league":{"teams":12},"draft":{}}',
    savedDraft({ teams: [{ name: 'A' }] }),
    savedDraft({ league: { teams: 2 }, teams: teams2, picks: [{ playerId: 'x', price: 'lots', team: 9 }] }),
    savedDraft({ myValues: { 'bdl-246': '50' } }),
  ];
  for (const storage of damaged) {
    const page = await open({ storage });
    assert.deepEqual(page.errors, [], storage);
    assert.match(await page.textContent('#log-msg'), /saved in this browser couldn’t be read/, storage);
    assert.match(await page.textContent('#setup-sum'), /\$200 budget · 12 teams · 13 spots/);
    assert.ok((await page.$$('#players-body tr[data-id]')).length > 100);
    assert.equal(await page.evaluate(() => localStorage.getItem('cap-drafter:v1:unreadable')), storage, 'the damaged copy is kept aside');
    await page.context().close();
  }
  // Saved before League setup had limits (a $5,000 budget was accepted then): still usable.
  let page = await open({ storage: savedDraft({ league: { teams: 2, budget: 5000 }, teams: teams2 }) });
  assert.equal(await page.textContent('#log-msg'), '');
  assert.match(await page.textContent('#setup-sum'), /\$5,000 budget · 2 teams/);
  await page.context().close();
  // A sound save comes back as it was, even with an unreadable display preference.
  const good = JSON.parse(savedDraft({ league: { teams: 2, budget: 100 }, teams: teams2, picks: [{ playerId: 'bdl-246', name: 'Nikola Jokic', price: 40, team: 1 }] }));
  page = await open({ storage: JSON.stringify({ ...good, tab: 'nowhere', sort: { key: 'constructor', dir: 1 } }) });
  assert.equal(await page.textContent('#log-msg'), '');
  assert.match(await page.textContent('#setup-sum'), /\$100 budget · 2 teams/);
  assert.equal(await page.textContent('#t-money'), '$160');
  assert.equal(await page.isVisible('#panel-me'), true);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

// Every width either side of each breakpoint (640, 720, 1180), with the bundled
// font and with a wider one that a phone or Linux may fall back to. Each element
// is measured against its own box, not the window.
const WIDTHS = [360, 390, 640, 641, 720, 721, 960, 1180, 1181, 1440];
test('at every width, even with a wider fallback font, nothing pushes the page sideways', { skip }, async () => {
  // A big league ($2,000 budgets), the longest team name allowed, a big sale, and a refusal showing.
  const teams = Array.from({ length: 20 }, (_, i) => ({ name: i === 0 ? 'My team' : i === 1 ? 'The Extremely Long Team Name Of Dunkers!' : `Team ${i + 1}` }));
  const storage = savedDraft({ league: { teams: 20, budget: 2000 }, teams, picks: [{ playerId: 'bdl-246', name: 'Nikola Jokic', price: 1999, team: 1 }] });
  const problems = [];
  for (const wide of [false, true]) {
    for (const width of WIDTHS) {
      const page = await open({ width, storage, context: { bypassCSP: true } });
      if (wide) await page.addStyleTag({ content: '* { font-family: "DejaVu Sans", Verdana, sans-serif !important; letter-spacing: 0.02em; }' });
      await page.fill('#search', 'Shai Gilgeous-Alexander');
      await page.evaluate(() => { document.getElementById('setup').open = true; });
      await page.fill('[name=teams]', '30');
      await page.press('[name=teams]', 'Tab');
      const found = await page.evaluate(() => {
        const sel = '.sold > *, .tick, .tick b, .b-prices > div, .b-bid, .b-title, .my-value, .log > *, .setup-grid > *, .board-head > *, .masthead-inner > *, .colophon-inner > *';
        const outside = [...document.querySelectorAll(sel)].filter((el) => el.offsetParent).filter((el) => {
          const r = el.getBoundingClientRect(), c = el.parentElement.getBoundingClientRect();
          return r.width && (r.left < c.left - 1 || r.right > c.right + 1);
        }).map((el) => el.textContent.trim().slice(0, 30));
        return { scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth, outside };
      });
      if (found.scroll || found.outside.length) problems.push(`${width}px${wide ? ' wide font' : ''}: scrolls ${found.scroll}px; outside: ${found.outside.join(' | ')}`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  }
  assert.deepEqual(problems, []);
});

test('unticking the last category is refused with a reason', { skip }, async () => {
  const page = await open();
  for (const key of ['ft', 'tpm', 'pts', 'reb', 'ast', 'stl', 'blk', 'tov']) await page.uncheck(`#cat-boxes input[value=${key}]`);
  await page.click('#cat-boxes input[value=fg]');
  assert.equal(await page.isChecked('#cat-boxes input[value=fg]'), true);
  assert.match(await page.textContent('#setup-msg'), /at least one category/);
  await page.check('#cat-boxes input[value=pts]');
  assert.equal(await page.textContent('#setup-msg'), '');
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('the privacy page says what Reset draft really clears, and opens from the app on this site', { skip }, async () => {
  const page = await open();
  assert.match(await logPick(page, 'Nikola Jokic', 70, 2), /for \$70/);
  await page.click('#players-body tr[data-id] td.player');
  await page.fill('#my-value', '45');
  await page.press('#my-value', 'Enter');
  await page.fill('#setup-form [name=budget]', '250');
  await page.press('#setup-form [name=budget]', 'Tab');
  await page.click('#reset-draft');
  // What the app does: the picks go; league settings and My values stay.
  assert.equal(await page.textContent('#pick-count'), '');
  assert.match(await page.textContent('#setup-sum'), /\$250 budget/);
  assert.match(await page.textContent('#my-values-count'), /1 player priced by you/);
  // What the privacy page says, reached from the app's own footer link.
  const href = await page.$eval('a[href$="privacy.html"]', (a) => a.href);
  assert.ok(href.startsWith(base), `${href} is on this site`);
  await page.goto(href);
  const stays = await page.textContent('main');
  assert.match(stays, /values you set yourself/);
  assert.match(stays, /Reset draft clears the picks and keeps the rest/);
  assert.doesNotMatch(stays, /or pressing Reset draft, deletes them/);
  await page.setViewportSize({ width: 360, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('a My value that Live has to move says so plainly, up or down', { skip }, async () => {
  // Two teams of one spot each. I priced the 3rd and 4th best players at $3 and $2;
  // once one spot is gone, the last spot will be one of mine, and the money left is his.
  let page = await open();
  const ids = await page.$$eval('#players-body tr[data-id]', (xs) => xs.slice(0, 4).map((x) => x.dataset.id));
  await page.context().close();
  const storage = savedDraft({ league: { teams: 2, rosterSize: 1, budget: 20 }, teams: [{ name: 'My team' }, { name: 'Team 2' }], myValues: { [ids[2]]: 3, [ids[3]]: 2 }, picks: [{ playerId: ids[0], name: 'Top', price: 5, team: 1 }] });
  page = await open({ storage });
  assert.equal(await page.textContent('#t-money'), '$35');
  await page.click(`#players-body tr[data-id="${ids[2]}"] td.player`);
  assert.equal(await page.textContent('#b-live'), '$35');
  assert.match(await page.textContent('#b-note'), /Your \$3 is raised to \$\d+ so the prices add up to the league’s money\. Live is \$35, not \$\d+, so live prices add up to the \$35 left\./);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

// Yahoo import (ADR 0014): Yahoo's API is stubbed at the network layer. Settings
// come from Yahoo, picks are logged by hand, and nothing from Yahoo is saved.
test('Connect Yahoo imports a league in memory, saves only the user’s own data, and credits Yahoo', { skip }, async () => {
  const { readFileSync } = await import('node:fs');
  const { parseLeague, parseLeagues } = await import('../server/yahoo-parse.js');
  const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/yahoo/${n}.json`, import.meta.url), 'utf8'));
  const league = parseLeague(fx('league'));
  const leagues = parseLeagues(fx('leagues'));
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => localStorage.setItem('cap-drafter:help-seen', '1'));
  await context.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: true, signedIn: true } }));
  await context.route('**/api/yahoo/leagues', (r) => r.fulfill({ json: { leagues } }));
  await context.route('**/api/yahoo/league?*', (r) => r.fulfill({ json: { league } }));
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector('#players-body tr');
  assert.equal(await page.isHidden('#yahoo-credit'), true, 'no credit line before any Yahoo data is shown');

  await page.click('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  await page.click('#league-import');
  await page.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  assert.equal(await page.inputValue('[name=budget]'), '250');
  assert.equal(await page.inputValue('[name=teams]'), '3');
  assert.equal(await page.isVisible('#yahoo-credit'), true);
  assert.match(await page.textContent('#yahoo-credit'), /Fantasy data provided by Yahoo Fantasy/);
  assert.equal(await page.getAttribute('#yahoo-credit a', 'href'), 'https://sports.yahoo.com/fantasy/');

  assert.match(await logPick(page, 'Nikola Jokic', 80, 1), /\$80/);
  const stored = await page.evaluate(() => ({ main: localStorage.getItem('cap-drafter:v1'), picks: localStorage.getItem('cap-drafter:yahoo-picks') }));
  const main = JSON.parse(stored.main);
  assert.equal(main.league.budget, 200, 'the saved setup is the user’s own, not Yahoo’s');
  assert.ok(!/Grinders|Dunk Tank|Brick City|Office Auction|466\.l\./.test(stored.main + stored.picks), 'no Yahoo team or league data in storage');
  assert.deepEqual(JSON.parse(stored.picks).picks.map((p) => [p.name, p.price, p.team]), [['Nikola Jokic', 80, 1]]);

  // A refresh: Yahoo's settings are gone until the user connects again, then the pick comes back.
  await page.reload();
  await page.waitForSelector('#players-body tr');
  assert.equal(await page.inputValue('[name=budget]'), '200');
  assert.match(await page.textContent('#yahoo-status'), /connect again: your 1 logged pick/);
  await page.click('#yahoo-import');
  await page.click('#league-import');
  await page.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  assert.equal(await page.evaluate(() => document.querySelectorAll('#sold-strip > *').length), 2, 'the pick is restored');

  await page.click('#yahoo-disconnect');
  assert.equal(await page.inputValue('[name=budget]'), '200');
  assert.equal(await page.isHidden('#yahoo-credit'), true);
  assert.equal(await page.evaluate(() => localStorage.getItem('cap-drafter:yahoo-picks')), null);
  assert.deepEqual(errors, []);
  await context.close();
});

test('hostile Yahoo data: HTML in names stays text, and an unusable league is refused', { skip }, async () => {
  const { readFileSync } = await import('node:fs');
  const { parseLeague } = await import('../server/yahoo-parse.js');
  const fx = parseLeague(JSON.parse(readFileSync(new URL('./fixtures/yahoo/league.json', import.meta.url), 'utf8')));
  const evil = '<img src=x onerror="window.pwned=1">';
  const good = { ...fx, name: evil, teams: fx.teams.map((t) => ({ ...t, name: `${evil}${t.id}` })), unsupported: [evil] };
  const huge = { ...fx, key: '466.l.2', name: 'Huge', teams: Array.from({ length: 30 }, (_, i) => ({ key: `466.l.2.t.${i + 1}`, id: i + 1, name: `T${i}`, mine: false })), numTeams: 30 };
  const leagues = [{ key: fx.key, name: evil, teams: 3, draftStatus: 'predraft', scoring: 'head' }, { key: '466.l.2', name: 'Huge', teams: 30, draftStatus: 'predraft', scoring: 'head' }];
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => localStorage.setItem('cap-drafter:help-seen', '1'));
  await context.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: true, signedIn: true } }));
  await context.route('**/api/yahoo/leagues', (r) => r.fulfill({ json: { leagues } }));
  await context.route('**/api/yahoo/league?*', (r) => r.fulfill({ json: { league: new URL(r.request().url()).searchParams.get('key') === '466.l.2' ? huge : good } }));
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector('#players-body tr');

  await page.click('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  await page.check('input[value="466.l.2"]');
  await page.click('#league-import');
  await page.waitForFunction(() => /can’t be imported/.test(document.getElementById('yahoo-status').textContent));
  assert.match(await page.textContent('#yahoo-status'), /Teams must be a whole number from 2 to 20/);
  assert.equal(await page.inputValue('[name=teams]'), '12', 'the setup is untouched');
  assert.equal(await page.isVisible('#yahoo-credit'), true, 'the message names a Yahoo league, so Yahoo is credited');

  await page.click('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  await page.click('#league-import');
  await page.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  assert.equal(await page.evaluate(() => window.pwned), undefined, 'no script ran');
  assert.equal(await page.evaluate(() => document.querySelectorAll('img[src="x"]').length), 0, 'no element was injected');
  assert.ok((await page.textContent('#yahoo-status')).includes(evil), 'the name shows as plain text');
  assert.deepEqual(errors, []);
  await context.close();
});

// ---------- independent review findings (2026-12-09) ----------
async function yahooContext(leagueFor, { dialogs = 'accept' } = {}) {
  const { readFileSync } = await import('node:fs');
  const { parseLeague } = await import('../server/yahoo-parse.js');
  const fx = parseLeague(JSON.parse(readFileSync(new URL('./fixtures/yahoo/league.json', import.meta.url), 'utf8')));
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => localStorage.setItem('cap-drafter:help-seen', '1'));
  await context.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: true, signedIn: true } }));
  const leagues = [{ key: '466.l.12345', name: 'A', teams: 3, draftStatus: 'draft', scoring: 'head' }, { key: '466.l.2', name: 'B', teams: 3, draftStatus: 'predraft', scoring: 'head' }];
  await context.route('**/api/yahoo/leagues', (r) => r.fulfill({ json: { leagues } }));
  await context.route('**/api/yahoo/league?*', (r) => r.fulfill({ json: { league: leagueFor(fx, new URL(r.request().url()).searchParams.get('key')) } }));
  context.dialogs = dialogs;
  context.on('page', (pg) => pg.on('dialog', (d) => (context.dialogs === 'accept' ? d.accept() : d.dismiss())));
  return context;
}
async function yahooPage(context) {
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(base);
  await page.waitForSelector('#players-body tr');
  return page;
}
async function importYahoo(page, key = '466.l.12345') {
  await page.click('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  await page.check(`input[value="${key}"]`);
  await page.click('#league-import');
  await page.waitForFunction(() => !/Importing|Loading|Checking/.test(document.getElementById('yahoo-status').textContent));
}
const storedPicks = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('cap-drafter:yahoo-picks') || 'null')?.picks ?? null);

test('a Yahoo league that lists no teams still imports, one named team per seat', { skip }, async () => {
  const context = await yahooContext((fx) => ({ ...fx, teams: [], numTeams: 12 }));
  const page = await yahooPage(context);
  await importYahoo(page);
  assert.match(await page.textContent('#yahoo-status'), /Imported/);
  assert.equal(await page.inputValue('[name=teams]'), '12');
  assert.deepEqual(page.errors, []);
  await context.close();
});

test('switching to another Yahoo league asks before clearing picks', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key, name: key === '466.l.2' ? 'B' : 'A' }), { dialogs: 'dismiss' });
  const page = await yahooPage(context);
  await importYahoo(page);
  await logPick(page, 'Nikola Jokic', 80, 1);
  await importYahoo(page, '466.l.2');
  assert.match(await page.textContent('#yahoo-status'), /cancelled/);
  assert.equal((await storedPicks(page)).length, 1, 'declined: the pick stays');
  context.dialogs = 'accept';
  await importYahoo(page, '466.l.2');
  assert.match(await page.textContent('#yahoo-status'), /Imported “B”/);
  assert.deepEqual(await storedPicks(page), [], 'accepted: a new draft');
  await context.close();
});

test('a budget set by hand while connected survives a refresh, with the picks logged under it', { skip }, async () => {
  const context = await yahooContext((fx) => ({ ...fx, budget: null }));
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.fill('[name=budget]', '400');
  await page.press('[name=budget]', 'Tab');
  assert.match(await logPick(page, 'Nikola Jokic', 300, 1), /\$300/);
  await page.reload();
  await page.waitForSelector('#players-body tr');
  await importYahoo(page);
  assert.equal(await page.inputValue('[name=budget]'), '400');
  assert.equal((await storedPicks(page)).length, 1, 'the $300 pick is restored');
  assert.doesNotMatch(await page.textContent('#log-msg'), /didn’t fit/);
  assert.deepEqual(page.errors, []);
  await context.close();
});

test('a tab connected to Yahoo never overwrites another tab’s own draft', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const own = await yahooPage(context);
  const connected = await yahooPage(context);
  await importYahoo(connected);
  await logPick(own, 'Victor Wembanyama', 60, 0);
  await logPick(connected, 'Nikola Jokic', 80, 1);
  await own.waitForTimeout(200);
  const saved = await own.evaluate(() => JSON.parse(localStorage.getItem('cap-drafter:v1')).draft.picks.map((p) => p.name));
  assert.deepEqual(saved, ['Victor Wembanyama']);
  assert.equal(await own.evaluate(() => document.querySelectorAll('#sold-strip > *').length), 2, 'still on screen in the first tab');
  await context.close();
});

test('the league picker shows Yahoo data, so the footer credits Yahoo while it is open', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const page = await yahooPage(context);
  await page.click('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  assert.equal(await page.isVisible('#yahoo-credit'), true);
  await page.click('#league-cancel');
  assert.equal(await page.isHidden('#yahoo-credit'), true, 'gone again once nothing from Yahoo is shown');
  await context.close();
});

// ---------- second review (2026-12-10) ----------
test('ticking every category while connected, then reconnecting after a refresh, restores cleanly', { skip }, async () => {
  const context = await yahooContext((fx) => fx); // 8 categories, no TO
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.check('input[name="cat"][value="tov"]'); // all 9 ticked: stored as categories: null
  await logPick(page, 'Nikola Jokic', 80, 1);
  const stored = await page.evaluate(() => localStorage.getItem('cap-drafter:yahoo-picks'));
  assert.doesNotMatch(stored, /categories/, 'no category list is saved');
  await page.reload();
  await page.waitForSelector('#players-body tr');
  await importYahoo(page);
  assert.match(await page.textContent('#yahoo-status'), /Imported/);
  assert.equal((await storedPicks(page)).length, 1);
  await importYahoo(page); // the same league again, without a refresh
  assert.match(await page.textContent('#yahoo-status'), /Imported/);
  assert.deepEqual(page.errors, []);
  await context.close();
});

test('unticking and re-ticking a category saves nothing from Yahoo', { skip }, async () => {
  const context = await yahooContext((fx) => ({ ...fx, categories: ['pts', 'reb', 'ast', 'fg', 'ft', 'tpm', 'stl', 'blk'] }));
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.uncheck('input[name="cat"][value="pts"]');
  await page.check('input[name="cat"][value="pts"]');
  await logPick(page, 'Nikola Jokic', 80, 1);
  const stored = JSON.parse(await page.evaluate(() => localStorage.getItem('cap-drafter:yahoo-picks')));
  assert.deepEqual(stored.edits, {});
  await context.close();
});

test('a connected tab keeps the values set in another tab', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const own = await yahooPage(context);
  const connected = await yahooPage(context);
  await importYahoo(connected);
  await own.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('cap-drafter:v1'));
    s.myValues = { jokicni01: 77 };
    localStorage.setItem('cap-drafter:v1', JSON.stringify(s));
  });
  await connected.waitForTimeout(200);
  await logPick(connected, 'Victor Wembanyama', 60, 1); // a save from the connected tab
  const saved = await own.evaluate(() => JSON.parse(localStorage.getItem('cap-drafter:v1')).myValues);
  assert.deepEqual(saved, { jokicni01: 77 });
  await context.close();
});

// ---------- third review (2026-12-10) ----------
test('re-importing the same league keeps a budget typed by hand, through a refresh', { skip }, async () => {
  const context = await yahooContext((fx) => ({ ...fx, budget: null }));
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.fill('[name=budget]', '400');
  await page.press('[name=budget]', 'Tab');
  await logPick(page, 'Nikola Jokic', 300, 1);
  await importYahoo(page); // same league, no refresh
  assert.equal(await page.inputValue('[name=budget]'), '400');
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('cap-drafter:yahoo-picks'))).edits, { budget: 400 });
  await page.reload();
  await page.waitForSelector('#players-body tr');
  await importYahoo(page);
  assert.equal(await page.inputValue('[name=budget]'), '400');
  assert.equal((await storedPicks(page)).length, 1);
  assert.deepEqual(page.errors, []);
  await context.close();
});

// ---------- fourth review (2026-12-10) ----------
test('only one tab holds a Yahoo league at a time, so tabs can’t overwrite each other’s picks', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const a = await yahooPage(context);
  const b = await yahooPage(context);
  await importYahoo(a);
  await logPick(a, 'Nikola Jokic', 80, 1);
  await b.click('#yahoo-import');
  await b.waitForFunction(() => /another tab/.test(document.getElementById('yahoo-status').textContent));
  assert.equal(await b.isHidden('#league-picker[open]'), true);
  await b.click('#tab-teams'); // any save from B
  assert.equal((await storedPicks(a)).length, 1, 'A’s pick is still saved');
  await a.click('#yahoo-disconnect');
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'free once A disconnects');
  await context.close();
});

test('a budget typed before any pick is restored after a refresh', { skip }, async () => {
  const context = await yahooContext((fx) => ({ ...fx, budget: null }));
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.fill('[name=budget]', '400');
  await page.press('[name=budget]', 'Tab');
  await page.reload();
  await page.waitForSelector('#players-body tr');
  await importYahoo(page);
  assert.equal(await page.inputValue('[name=budget]'), '400');
  await context.close();
});

test('a Yahoo error message is shown once, not doubled', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  await context.route('**/api/yahoo/leagues', (r) => r.fulfill({ status: 502, json: { error: 'yahoo_error', message: 'Yahoo didn’t answer. Try again in a moment.' } }));
  const page = await yahooPage(context);
  await page.click('#yahoo-import');
  await page.waitForFunction(() => /answer/.test(document.getElementById('yahoo-status').textContent));
  assert.equal(await page.textContent('#yahoo-status'), 'Yahoo didn’t answer. Try again in a moment.');
  await context.close();
});

// ---------- fifth review (2026-12-10) ----------
test('a failed Connect never leaves the Yahoo lock held', { skip }, async () => {
  for (const [why, route] of [
    ['rate limited', (r) => r.fulfill({ status: 429, json: { error: 'rate_limited', message: 'Yahoo is busy right now. Try again in a minute.' } })],
    ['no leagues', (r) => r.fulfill({ json: { leagues: [] } })],
  ]) {
    const context = await yahooContext((fx) => fx);
    const a = await yahooPage(context);
    await a.route('**/api/yahoo/leagues', route);
    await a.click('#yahoo-import');
    await a.waitForFunction(() => /busy|No NBA leagues/.test(document.getElementById('yahoo-status').textContent));
    const b = await yahooPage(context);
    await importYahoo(b);
    assert.match(await b.textContent('#yahoo-status'), /Imported/, `tab B can connect after tab A: ${why}`);
    await context.close();
  }
  const context = await yahooContext((fx) => fx);
  const a = await yahooPage(context);
  await a.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: false, signedIn: false } }));
  await a.click('#yahoo-import');
  await a.waitForFunction(() => /isn’t set up/.test(document.getElementById('yahoo-status').textContent));
  const b = await yahooPage(context);
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'tab B can connect after tab A: not configured');
  await context.close();
});

test('a double click on Connect Yahoo never shows the other-tab message', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const page = await yahooPage(context);
  await page.evaluate(() => { window.msgs = []; new MutationObserver(() => window.msgs.push(document.getElementById('yahoo-status').textContent)).observe(document.getElementById('yahoo-status'), { childList: true, characterData: true, subtree: true }); });
  await page.dblclick('#yahoo-import');
  await page.waitForSelector('#league-picker[open]');
  assert.ok(!(await page.evaluate(() => window.msgs)).some((m) => /another tab/.test(m)));
  await page.click('#league-import');
  await page.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  await context.close();
});

// ---------- sixth review (2026-12-10) ----------
test('Disconnect while another league is loading leaves this tab disconnected and the lock free', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key }));
  const a = await yahooPage(context);
  await importYahoo(a);
  let release;
  const gate = new Promise((r) => { release = r; });
  let loaded;
  const done = new Promise((r) => { loaded = r; });
  await a.route('**/api/yahoo/league?*', async (r) => { await gate; await r.fallback(); loaded(); });
  await a.click('#yahoo-import');
  await a.waitForSelector('#league-picker[open]');
  await a.check('input[value="466.l.2"]');
  await a.click('#league-import');
  await a.click('#yahoo-disconnect');
  await a.waitForFunction(() => /Disconnected/.test(document.getElementById('yahoo-status').textContent));
  release();
  await done;
  await a.waitForTimeout(300);
  assert.match(await a.textContent('#yahoo-status'), /Disconnected/, 'the late import is dropped');
  assert.equal(await a.isHidden('#yahoo-disconnect'), true);
  const b = await yahooPage(context);
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'tab B can connect');
  await context.close();
});

test('a double click whose second call fails never connects without the lock', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const a = await yahooPage(context);
  let n = 0;
  await a.route('**/api/yahoo/leagues', async (r) => {
    if (n++ === 0) { await new Promise((x) => setTimeout(x, 300)); return r.fallback(); }
    return r.fulfill({ status: 429, json: { error: 'rate_limited', message: 'Yahoo is busy right now. Try again in a minute.' } });
  });
  await a.dblclick('#yahoo-import');
  await a.waitForSelector('#league-picker[open]');
  await a.click('#league-import');
  await a.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  const b = await yahooPage(context);
  await b.click('#yahoo-import');
  await b.waitForFunction(() => /another tab|Imported/.test(document.getElementById('yahoo-status').textContent));
  assert.match(await b.textContent('#yahoo-status'), /another tab/, 'A holds the lock, so B is refused');
  await context.close();
});

// ---------- seventh review (2026-12-10) ----------
test('Disconnect while Connect is still loading leagues cancels it, and frees the lock', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key }));
  const a = await yahooPage(context);
  await importYahoo(a);
  let release;
  const gate = new Promise((r) => { release = r; });
  await a.route('**/api/yahoo/leagues', async (r) => { await gate; await r.fulfill({ json: { leagues: [{ key: '466.l.2', name: 'B', teams: 3, draftStatus: 'predraft', scoring: 'head' }] } }); });
  await a.click('#yahoo-import');
  await a.waitForFunction(() => /Loading/.test(document.getElementById('yahoo-status').textContent));
  await a.click('#yahoo-disconnect');
  await a.waitForFunction(() => /Disconnected/.test(document.getElementById('yahoo-status').textContent));
  release();
  await a.waitForTimeout(800);
  assert.match(await a.textContent('#yahoo-status'), /Disconnected/, 'the cancelled Connect doesn’t import');
  assert.equal(await a.isHidden('#yahoo-disconnect'), true);
  assert.equal(await a.evaluate(() => document.getElementById('league-picker').open), false);
  const b = await yahooPage(context);
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'tab B can connect');
  await context.close();
});

test('a new Connect right after Disconnect works, and the cancelled one can’t free its lock', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key }));
  const a = await yahooPage(context);
  await importYahoo(a);
  let release;
  const gate = new Promise((r) => { release = r; });
  let loaded;
  const done = new Promise((r) => { loaded = r; });
  await a.route('**/api/yahoo/league?key=466.l.2', async (r) => { await gate; await r.fallback(); loaded(); });
  await a.click('#yahoo-import');
  await a.waitForSelector('#league-picker[open]');
  await a.check('input[value="466.l.2"]');
  await a.click('#league-import');
  await a.click('#yahoo-disconnect');
  await a.waitForFunction(() => /Disconnected/.test(document.getElementById('yahoo-status').textContent));
  await a.click('#yahoo-import'); // not ignored while the cancelled import still loads
  await a.waitForSelector('#league-picker[open]');
  release();
  await done;
  await a.waitForTimeout(300);
  const b = await yahooPage(context);
  await b.click('#yahoo-import');
  await b.waitForFunction(() => /another tab|leagues/.test(document.getElementById('yahoo-status').textContent));
  assert.match(await b.textContent('#yahoo-status'), /another tab/, 'A’s new Connect still holds the lock');
  await a.check('input[value="466.l.12345"]');
  await a.click('#league-import');
  await a.waitForFunction(() => /Imported/.test(document.getElementById('yahoo-status').textContent));
  await context.close();
});

test('an unexpected answer from the server says so and frees the lock', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const a = await yahooPage(context);
  for (const [status, body, said] of [[200, '{}', 'Something went wrong talking to Yahoo. Try again.'], [500, 'null', "Yahoo didn't answer: HTTP 500"]]) {
    await a.unroute('**/api/yahoo/leagues');
    await a.route('**/api/yahoo/leagues', (r) => r.fulfill({ status, contentType: 'application/json', body }));
    await a.click('#yahoo-import');
    await a.waitForFunction(() => /went wrong|answer/.test(document.getElementById('yahoo-status').textContent));
    assert.equal(await a.textContent('#yahoo-status'), said, `${status} ${body}`);
    await a.evaluate(() => { document.getElementById('yahoo-status').textContent = ''; });
  }
  const b = await yahooPage(context);
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'tab B can connect');
  await context.close();
});

// ---------- eighth review (2026-12-10) ----------
test('Disconnect while the page is leaving for Yahoo sign-in stops it, so it doesn’t come back connected', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key }));
  const a = await yahooPage(context);
  await importYahoo(a);
  await a.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: true, signedIn: false } }));
  await a.route('**/api/yahoo/leagues', (r) => r.fulfill({ json: { leagues: [{ key: '466.l.2', name: 'B', teams: 3, draftStatus: 'predraft', scoring: 'head' }] } }));
  let asked;
  const leaving = new Promise((r) => { asked = r; });
  await a.route('**/api/auth/login', async (r) => { asked(); await new Promise((x) => setTimeout(x, 1000)); await r.fulfill({ status: 302, headers: { location: `${base}?yahoo=connected` } }).catch(() => { /* stopped */ }); });
  // Clicked inside the page, Disconnect once sign-in has been asked for:
  // Playwright's own click would wait on the navigation.
  await a.evaluate(() => {
    document.getElementById('yahoo-import').click();
    setTimeout(() => document.getElementById('yahoo-disconnect').click(), 300);
  });
  await leaving;
  await a.waitForTimeout(2500);
  await a.waitForSelector('#players-body tr');
  assert.match(await a.textContent('#yahoo-status'), /Disconnected/);
  assert.equal(await a.isHidden('#yahoo-disconnect'), true);
  await context.close();
});

// ---------- ninth review (2026-12-10) ----------
test('a sign-in trip that is stopped (Esc, the Stop button) never leaves the Yahoo lock held', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const a = await yahooPage(context);
  await a.route('**/api/yahoo/session', (r) => r.fulfill({ json: { configured: true, signedIn: false } }));
  let asked;
  const leaving = new Promise((r) => { asked = r; });
  await a.route('**/api/auth/login', async (r) => { asked(); await new Promise((x) => setTimeout(x, 1000)); await r.fulfill({ status: 302, headers: { location: `${base}?yahoo=connected` } }).catch(() => { /* stopped */ }); });
  await a.evaluate(() => {
    document.getElementById('yahoo-import').click();
    setTimeout(() => window.stop(), 300); // what Esc or the Stop button does
  });
  await leaving;
  await a.waitForTimeout(1500);
  const b = await yahooPage(context);
  await importYahoo(b);
  assert.match(await b.textContent('#yahoo-status'), /Imported/, 'tab B can connect');
  await context.close();
});

// ---------- tenth review (2026-12-10) ----------
test('a second Import click while the page leaves for sign-in doesn’t stop Disconnect from cancelling the trip', { skip }, async () => {
  const context = await yahooContext((fx, key) => ({ ...fx, key }));
  const a = await yahooPage(context);
  await importYahoo(a);
  let sessions = 0;
  await a.route('**/api/yahoo/session', async (r) => {
    if (++sessions > 1) await new Promise((x) => setTimeout(x, 400));
    await r.fulfill({ json: { configured: true, signedIn: false } }).catch(() => { /* stopped */ });
  });
  await a.route('**/api/yahoo/leagues', (r) => r.fulfill({ json: { leagues: [{ key: '466.l.2', name: 'B', teams: 3, draftStatus: 'predraft', scoring: 'head' }] } }));
  let asked;
  const leaving = new Promise((r) => { asked = r; });
  await a.route('**/api/auth/login', async (r) => { asked(); await new Promise((x) => setTimeout(x, 1000)); await r.fulfill({ status: 302, headers: { location: `${base}?yahoo=connected` } }).catch(() => { /* stopped */ }); });
  await a.evaluate(() => {
    document.getElementById('yahoo-import').click();
    setTimeout(() => document.getElementById('yahoo-import').click(), 200);
    setTimeout(() => document.getElementById('yahoo-disconnect').click(), 350);
  });
  await leaving;
  await a.waitForTimeout(2500);
  await a.waitForSelector('#players-body tr');
  assert.match(await a.textContent('#yahoo-status'), /Disconnected/);
  assert.equal(await a.isHidden('#yahoo-disconnect'), true);
  await context.close();
});

// ---------- first visit: a short welcome, then an optional tour ----------

// Visible words in the welcome, with the "How the prices are made" fold closed.
const welcomeWords = (page) => page.evaluate(() => {
  const d = document.getElementById('help');
  const clone = d.cloneNode(true);
  clone.querySelectorAll('details > :not(summary)').forEach((n) => n.remove());
  return clone.textContent.trim().split(/\s+/).length;
});

// Does the tour's ring sit over the element, and is the element on screen?
const ringOver = (page, selector) => page.evaluate((sel) => {
  const t = document.querySelector(sel).getBoundingClientRect();
  const r = document.querySelector('.tour-ring').getBoundingClientRect();
  const inView = t.top >= 0 && t.top < innerHeight;
  // A ring is kept 2px inside the window, so a full-width control is ringed to that edge.
  return inView && r.left <= Math.max(t.left, 2) + 1 && r.top <= Math.max(t.top, 2) + 1
    && r.right >= Math.min(t.right, innerWidth - 2) - 1 && r.bottom >= Math.min(t.bottom, innerHeight - 2) - 1;
}, selector);

const TOUR = ['#setup', '#yahoo-import', '#search', '#block .b-bid', '#log-form', '#players-body td.val[data-edit]'];

test('a first visit opens a short welcome, with the detail folded away', { skip }, async () => {
  const page = await open({ firstVisit: true });
  assert.equal(await page.isVisible('#help'), true);
  const words = await welcomeWords(page);
  assert.ok(words <= 70, `the welcome is ${words} words; keep it to 70 or fewer`);
  assert.equal(await page.$eval('#help details', (d) => d.open), false);
  assert.equal(await page.isVisible('#help-tour'), true);
  assert.equal(await page.isVisible('#help-close'), true);
  await page.click('#help-close');
  await page.reload();
  await page.waitForSelector('#players-body tr');
  assert.equal(await page.isVisible('#help'), false, 'closing it marks it seen');
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

for (const [width, height] of [[1280, 900], [390, 844]]) {
  test(`the tour steps through the 6 real controls, back and forth, at ${width}px`, { skip }, async () => {
    const page = await open({ firstVisit: true, width, height });
    await page.click('#help-tour');
    assert.equal(await page.isVisible('#help'), false);
    for (let i = 0; i < TOUR.length; i++) {
      await page.waitForFunction((n) => document.querySelector('.tour-step')?.textContent.includes(`${n} of 6`), i + 1);
      await page.waitForTimeout(400);
      assert.ok(await ringOver(page, TOUR[i]), `step ${i + 1} highlights ${TOUR[i]}`);
      const card = await page.$eval('.tour-card', (c) => { const r = c.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; });
      assert.ok(card.l >= 0 && card.r <= width && card.t >= 0 && card.b <= height, `step ${i + 1}'s card is on screen`);
      if (i === 1) {
        await page.click('.tour-back');
        await page.waitForFunction(() => document.querySelector('.tour-step').textContent.includes('1 of 6'));
        await page.click('.tour-next');
        await page.waitForFunction(() => document.querySelector('.tour-step').textContent.includes('2 of 6'));
        await page.waitForTimeout(400);
      }
      if (i < TOUR.length - 1) await page.click('.tour-next');
    }
    assert.match(await page.textContent('.tour-next'), /Done/);
    await page.click('.tour-next');
    assert.equal(await page.$('.tour'), null, 'Done removes the tour');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });
}

test('Escape ends the tour, focus goes back, and How it works can start it again', { skip }, async () => {
  const page = await open();
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForSelector('.tour-card');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('tour-next')), true, 'focus moves into the tour');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.tour-card')), true, 'Tab stays inside the tour');
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.tour'), null);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'help-open');
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForSelector('.tour-card');
  await page.click('.tour-skip');
  assert.equal(await page.$('.tour'), null);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('the tour leaves the page as it found it: setup, board scroll, focus, nothing inert', { skip }, async () => {
  const page = await open({ width: 390, height: 844 });
  await page.evaluate(() => {
    document.getElementById('setup').open = false;
    document.querySelector('.board .table-wrap').scrollLeft = 120;
  });
  await page.click('#help-open');
  await page.click('#help-tour');
  for (let i = 0; i < TOUR.length; i++) {
    await page.waitForFunction((n) => document.querySelector('.tour-step')?.textContent.startsWith(`${n} of`), i + 1);
    await page.click('.tour-next');
  }
  assert.equal(await page.$('.tour'), null);
  const after = await page.evaluate(() => ({
    setupOpen: document.getElementById('setup').open,
    left: document.querySelector('.board .table-wrap').scrollLeft,
    focus: document.activeElement?.id,
    inert: [...document.body.children].filter((n) => n.inert).map((n) => n.tagName),
  }));
  assert.deepEqual(after, { setupOpen: false, left: 120, focus: 'help-open', inert: [] });
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('Escape still ends the tour after a click on the dimmed page, and a second tour never stacks', { skip }, async () => {
  const page = await open();
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForSelector('.tour-card');
  await page.mouse.click(5, 895);
  await page.click('.tour-text');
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.tour'), null, 'Escape works with focus anywhere');
  await page.evaluate(async () => {
    const { startTour } = await import('./tour.js');
    const steps = [{ target: () => document.getElementById('search'), text: 'a' }];
    startTour(steps);
    startTour(steps);
  });
  assert.equal(await page.locator('.tour').count(), 1);
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => [...document.body.children].filter((n) => n.inert).length), 0);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

// ---------- review of the welcome + Yahoo merge ----------
test('the league picker opening mid-tour ends the tour, so the page never locks up', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const page = await yahooPage(context);
  let release;
  const gate = new Promise((r) => { release = r; });
  await page.route('**/api/yahoo/leagues', async (r) => { await gate; await r.fallback(); });
  await page.click('#yahoo-import');
  await page.waitForFunction(() => /Loading/.test(document.getElementById('yahoo-status').textContent));
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForSelector('.tour-card');
  release();
  await page.waitForSelector('#league-picker[open]');
  assert.equal(await page.$('.tour'), null, 'the tour ended');
  assert.equal(await page.evaluate(() => [...document.body.children].filter((n) => n.inert).length), 0);
  await page.click('#league-cancel', { timeout: 3000 });
  assert.match(await page.textContent('#yahoo-status'), /cancelled/);
  assert.deepEqual(page.errors, []);
  await context.close();
});

test('once a Yahoo league is connected, the tour describes Import another league', { skip }, async () => {
  const context = await yahooContext((fx) => fx);
  const page = await yahooPage(context);
  await importYahoo(page);
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForFunction(() => document.querySelector('.tour-step')?.textContent.startsWith('1 of'));
  assert.doesNotMatch(await page.textContent('.tour-text'), /defaults/);
  await page.click('.tour-next');
  await page.waitForFunction(() => document.querySelector('.tour-step').textContent.startsWith('2 of'));
  assert.match(await page.textContent('.tour-text'), /Import another Yahoo league/);
  await page.keyboard.press('Escape');
  assert.deepEqual(page.errors, []);
  await context.close();
});

test('the first-visit welcome never opens over a tour started while the board loads', { skip }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // Storage that won't keep the welcome's seen flag, so the welcome still wants to open after loading.
  await context.addInitScript(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'cap-drafter:help-seen') throw new Error('blocked'); return set.call(this, k, v); }; });
  let release;
  const gate = new Promise((r) => { release = r; });
  await context.route('**/data/players.json', async (r) => { await gate; await r.fallback(); });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.click('#help-open');
  await page.click('#help-tour');
  await page.waitForSelector('.tour-card');
  release();
  await page.waitForSelector('#players-body tr');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => document.getElementById('help').open), false, 'the welcome stayed shut');
  await page.click('.tour-skip', { timeout: 3000 });
  assert.equal(await page.$('.tour'), null);
  assert.deepEqual(errors, []);
  await context.close();
});
