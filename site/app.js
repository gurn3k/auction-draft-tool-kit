// Draft-room UI. All the maths lives in lib/; this file reads the forms, keeps
// state in memory (and in localStorage as a convenience) and renders.
import { CATEGORIES, DURABILITY, YAHOO_DEFAULTS, livePrices, myValueRoom, rosterSpots, shortSeasons, valuePlayers } from './lib/valuation.js';
import { LEAGUE_LIMITS, SCARCE_LEFT, addPick, bidCeiling, categorySupply, categoryTotals, checkPick, leagueProblem, newDraft, parseDollars, removePick, scarceStrengths, teamSummaries, usableSave, wholeNumber } from './lib/draft.js';
import { projectionsFromCsv } from './lib/csv.js';
import { fitDrivers, fitFactor, fitStrength, needWeights, worthToYou } from './lib/fit.js';
import { findPlayer } from './lib/match.js';
import { customId } from './lib/names.js';
import { leagueFromYahoo, userEdits } from './lib/yahoo.js';
import { endTour, startTour } from './tour.js';

const STORE = 'cap-drafter:v1';
// Picks logged while a Yahoo league is connected. They're the user's own entries
// (player, price, team number), kept so a refresh mid-draft doesn't lose them.
// The league they belong to comes from Yahoo, so it isn't saved (ADR 0014).
const YAHOO_PICKS = 'cap-drafter:yahoo-picks';
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
  return node;
}

const money = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const pct = (n) => `${n >= 0 ? '+' : '−'}${Math.abs(n * 100).toFixed(1)}%`;
const fmtZ = (z) => (Math.abs(z) < 0.05 ? '0.0' : `${z > 0 ? '' : '−'}${Math.abs(z).toFixed(1)}`);
const zClass = (z) => (z >= 1.5 ? 'g3' : z >= 0.75 ? 'g2' : z >= 0.25 ? 'g1' : z <= -1.5 ? 'b3' : z <= -0.75 ? 'b2' : z <= -0.25 ? 'b1' : '');
const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const state = {
  league: { ...YAHOO_DEFAULTS },
  draft: newDraft(YAHOO_DEFAULTS),
  source: 'bundled',
  csv: null, // { name, players }
  myValues: {}, // { [playerId]: dollars } the user set by hand (ADR 0011)
  sort: { key: 'live', dir: -1 },
  fit: true, // Bid to follows Worth to you (ADR 0006)
  query: '',
  showDrafted: false,
  tab: 'me',
  selected: null,
  // A connected Yahoo league, held in memory only: { key, name, warnings, imported } (ADR 0014).
  yahoo: null,
};
// Saved from a Yahoo session before the page reloaded, waiting for the user to
// connect that league again: { picks, edits }. Both are the user's own entries.
let pendingYahooPicks = null;
// Yahoo data is on screen (the league picker, or a message naming a league), so
// the footer must credit Yahoo Fantasy even before a league is imported.
let yahooOnScreen = false;
let bundled = { players: [], season: '', source: '' };
let rookieHistory = null; // past rookie seasons, for draft-slot estimates (ADR 0012)
let valued = [];
let valuedKey = '';

// ---------- persistence (a per-browser convenience; the app works without it) ----------
// The user's own setup as saved (or Yahoo's defaults), never a Yahoo import.
function ownLeague() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (saved && usableSave(saved, CATEGORIES.map((c) => c.key))) return saved.league;
  } catch { /* blocked or damaged */ }
  return { ...YAHOO_DEFAULTS };
}
// Set while re-rendering for another tab's save, so that render doesn't save
// in turn and set off the other tab again.
let fromOtherTab = false;
function save() {
  if (fromOtherTab) return;
  try {
    const { source, csv, myValues, sort, fit, showDrafted, tab } = state;
    if (!state.yahoo) {
      const { league, draft } = state;
      localStorage.setItem(STORE, JSON.stringify({ league, draft, source, csv, myValues, sort, fit, showDrafted, tab, minGames15: true }));
      return;
    }
    // Nothing imported from Yahoo is written. The user's own setup and draft stay
    // exactly as saved (another tab may be using them), and only their other
    // preferences are updated. Their picks, and any setting they changed by hand
    // since the import, are saved on their own.
    const text = localStorage.getItem(STORE);
    let saved = null;
    try { saved = JSON.parse(text || 'null'); } catch { /* damaged */ }
    const usable = saved && usableSave(saved, CATEGORIES.map((c) => c.key));
    if (text && !usable) {
      try { localStorage.setItem(UNREADABLE, text); } catch { /* nowhere to keep it */ } // as load() does
    }
    const own = usable ? saved : { league: { ...YAHOO_DEFAULTS }, draft: newDraft(YAHOO_DEFAULTS), minGames15: true };
    localStorage.setItem(STORE, JSON.stringify({ ...own, source, csv, myValues, sort, fit, showDrafted, tab }));
    const edits = userEdits(state.league, state.yahoo.imported);
    localStorage.setItem(YAHOO_PICKS, JSON.stringify({ picks: state.draft.picks.map(({ playerId, name, price, team }) => ({ playerId, name, price, team })), edits }));
  } catch { /* storage full or blocked: keep going in memory */ }
}
function loadYahooPicks() {
  try {
    const saved = JSON.parse(localStorage.getItem(YAHOO_PICKS) || 'null');
    const edits = userEdits(saved?.edits, {}); // damaged or foreign values are dropped
    const ok = Array.isArray(saved?.picks) && (saved.picks.length || Object.keys(edits).length)
      && saved.picks.every((p) => typeof p?.playerId === 'string' && Number.isInteger(p.price) && p.price >= 1 && Number.isInteger(p.team) && p.team >= 0);
    pendingYahooPicks = ok ? { picks: saved.picks, edits } : null;
    if (!ok) localStorage.removeItem(YAHOO_PICKS);
  } catch { pendingYahooPicks = null; }
}
const forgetYahooPicks = () => { pendingYahooPicks = null; try { localStorage.removeItem(YAHOO_PICKS); } catch { /* blocked */ } };
// Another tab saved (say, picks logged there): take its state so neither tab
// overwrites the other's picks with a stale copy.
window.addEventListener('storage', (e) => {
  if (e.key !== STORE || !e.newValue) return;
  // A tab with a Yahoo league on screen keeps its own (unsaved) league and draft,
  // but takes the user's other saved data (their values, projections file), so
  // its next save doesn't put back a stale copy.
  if (state.yahoo) {
    try {
      const saved = JSON.parse(e.newValue);
      if (!usableSave(saved, CATEGORIES.map((c) => c.key))) return;
      state.myValues = saved.myValues ?? {};
      state.csv = saved.csv ?? null;
      state.source = saved.source === 'csv' && state.csv ? 'csv' : 'bundled';
      if (typeof saved.sort?.key === 'string' && (saved.sort.dir === 1 || saved.sort.dir === -1)) state.sort = saved.sort;
      if (typeof saved.fit === 'boolean') state.fit = saved.fit;
      if (typeof saved.showDrafted === 'boolean') state.showDrafted = saved.showDrafted;
      if (['me', 'teams', 'picks'].includes(saved.tab)) state.tab = saved.tab;
      $('show-drafted').checked = state.showDrafted;
      fromOtherTab = true;
      try { render(); } finally { fromOtherTab = false; }
    } catch { /* unreadable: keep what's on screen */ }
    return;
  }
  if (!load()) logMsg(UNREADABLE_MSG, 'error');
  fillSetup();
  render();
});
// A save that doesn't describe a usable draft (damaged, or edited by hand) used
// to stop every render, leaving an empty board on every reload. Now it's copied
// aside, the app starts fresh, and says so. Returns false for a damaged save.
const UNREADABLE = `${STORE}:unreadable`;
function load() {
  let text;
  try {
    text = localStorage.getItem(STORE);
  } catch { return true; /* storage blocked: work in memory */ }
  if (!text) return true;
  let saved;
  try { saved = JSON.parse(text); } catch { saved = undefined; }
  if (!usableSave(saved, CATEGORIES.map((c) => c.key))) {
    try { localStorage.setItem(UNREADABLE, text); } catch { /* nowhere to keep it */ }
    return false;
  }
  const { league, draft, source, csv, myValues, sort, fit, showDrafted, tab } = saved;
  Object.assign(state, { league, draft, csv: csv ?? null, myValues: myValues ?? {} });
  // Display preferences fall back to the defaults when they aren't readable.
  state.source = source === 'csv' && state.csv ? 'csv' : 'bundled';
  if (typeof sort?.key === 'string' && (sort.dir === 1 || sort.dir === -1)) state.sort = sort;
  if (typeof fit === 'boolean') state.fit = fit;
  if (typeof showDrafted === 'boolean') state.showDrafted = showDrafted;
  if (['me', 'teams', 'picks'].includes(tab)) state.tab = tab;
  // The default minimum games went from 20 to 15 (ADR 0002). A save still on
  // the old default moves once; a minimum the user set themselves is kept.
  if (!saved.minGames15 && state.league.minGames === 20) state.league.minGames = YAHOO_DEFAULTS.minGames;
  return true;
}
const UNREADABLE_MSG = 'The draft saved in this browser couldn’t be read, so this is a fresh one.';

// ---------- derived data ----------
const players = () => (state.source === 'csv' && state.csv ? state.csv.players : bundled.players);
// The categories this league scores (all 9 unless the setup unticks some).
// Scarcity skips negative categories: nearly every low-minute player is "strong" in TO.
const supplyCats = () => cats().filter((c) => !c.negative);
const cats = () => CATEGORIES.filter((c) => (state.league.categories ?? CATEGORIES.map((x) => x.key)).includes(c.key));

function getValued() {
  // Rookie estimates come with the bundled data; a CSV brings its own projections.
  const history = state.source === 'csv' ? null : rookieHistory;
  const key = JSON.stringify([state.source, state.csv?.name, state.csv?.players.length, state.league, state.myValues, !!history]);
  if (key !== valuedKey) {
    valued = valuePlayers(players(), state.league, { categories: cats(), myValues: state.myValues, rookieHistory: history });
    valuedKey = key;
  }
  return valued;
}

function derive() {
  const v = getValued();
  const live = livePrices(v, state.draft.picks, state.league);
  const teams = teamSummaries(state.draft, state.league);
  const me = teams[state.draft.myTeam];
  const byId = new Map(players().map((p) => [p.id, p]));
  for (const p of v) byId.set(p.id, p);
  // Players on a current roster with no stats to value (rookies, players who sat
  // out last season, or who played under the games minimum) still go on the
  // board, below everyone valued, so they can be found and logged.
  const vIds = new Set(v.map((p) => p.id));
  const board = [...v, ...players().filter((p) => !vIds.has(p.id) && (p.added || (p.team && p.team !== 'FA')))];
  // Worth to you (ADR 0006): Live tilted toward my roster's category gaps.
  const vById = new Map(v.map((p) => [p.id, p]));
  const totals = categoryTotals(me.picks.map((pk) => vById.get(pk.playerId)).filter(Boolean), cats());
  const strength = state.fit ? fitStrength(me.picks.length, state.league.rosterSize) : 0;
  const weights = needWeights(totals, cats(), strength);
  const fit = { strength, weights, replacement: live.replacement };
  // A value the user set is already what he's worth to them, so it isn't tilted again.
  fit.worth = (p) => worthToYou(live.prices.get(p.id) ?? 0, strength && !p.mine ? fitFactor(p, live.replacement, weights, cats()) : 1);
  return { v, board, live, teams, me, byId, fit };
}

// ---------- setup ----------
const form = $('setup-form');

function fillSetup() {
  for (const k of ['budget', 'teams', 'rosterSize', 'minGames']) form.elements[k].value = state.league[k];
  const on = new Set(cats().map((c) => c.key));
  $('cat-boxes').replaceChildren(...CATEGORIES.map((c) => el('label', { class: 'check' },
    el('input', { type: 'checkbox', name: 'cat', value: c.key, checked: on.has(c.key) }), ` ${c.label}`)));
  const sel = $('my-team-select');
  sel.replaceChildren(...state.draft.teams.map((t, i) => el('option', { value: i, selected: i === state.draft.myTeam }, `Team ${i + 1}${t.name.startsWith('Team ') || t.name === 'My team' ? '' : ` (${t.name})`}`)));
  form.querySelector(`input[name="source"][value="${state.source}"]`).checked = true;
  form.elements.fit.checked = state.fit;
  $('source-csv').disabled = !state.csv;
  $('csv-status').textContent = state.csv ? `Loaded ${state.csv.players.length} players from ${state.csv.name}.` : 'No file loaded. Columns: name, FGM/FGA (or FG%), FTM/FTA (or FT%), 3PM, PTS, REB, AST, STL, BLK, TO.';
  $('csv-status').classList.remove('error');
  renderMyValuesStatus();
  showSetupProblem(null);
}

// A setting that can't be used is refused out loud, under the form, and the
// field keeps what was typed until it's fixed. The league keeps its last good settings.
function showSetupProblem(problem) {
  $('setup-msg').textContent = problem?.message ?? '';
  for (const k of Object.keys(LEAGUE_LIMITS)) {
    if (problem?.field === k) form.elements[k].setAttribute('aria-invalid', 'true');
    else form.elements[k].removeAttribute('aria-invalid');
  }
}

function renderMyValuesStatus() {
  const n = Object.keys(state.myValues).length;
  $('my-values-status').hidden = !n;
  $('my-values-count').textContent = `${n} player${n === 1 ? '' : 's'} priced by you.`;
}

function setupSummary() {
  const l = state.league;
  const src = state.source === 'csv' ? state.csv.name : `${bundled.season} stats`;
  $('setup-sum').textContent = `${money(l.budget)} budget · ${l.teams} teams · ${l.rosterSize} spots · ${src}`;
}

function readLeague() {
  // Whole numbers only: a blank box, "12.5" or "1e1" is refused, not rounded or guessed.
  const n = (k) => wholeNumber(form.elements[k].value);
  // The budget is typed money, read like a price: "1,000" yes, "1.000" asks which.
  const budget = parseDollars(form.elements.budget.value);
  return {
    next: { teams: n('teams'), budget: budget.value ?? NaN, rosterSize: n('rosterSize'), minGames: n('minGames'), categories: state.league.categories },
    budgetError: budget.error,
  };
}

// `quiet` is for the pause while typing: a good value is applied, but a half-typed
// one isn't flagged until the box is left or Enter is pressed.
function onLeagueChange({ quiet = false } = {}) {
  const { next, budgetError } = readLeague();
  const shapeChanged = next.teams !== state.league.teams || next.rosterSize !== state.league.rosterSize;
  const problem = budgetError ? { field: 'budget', message: `Budget per team: ${budgetError}` } : leagueProblem(next, shapeChanged ? null : state.draft);
  if (!quiet || !problem) showSetupProblem(problem);
  // A number input also fires "change" on blur. Re-rendering then would swap the
  // table out from under the click that caused the blur, so do nothing if unchanged.
  if (problem || JSON.stringify(next) === JSON.stringify(state.league)) return;
  if (shapeChanged && state.draft.picks.length) {
    if (!confirm('Changing teams or roster spots starts the draft over. Clear the picks logged so far?')) {
      fillSetup();
      return;
    }
  }
  if (next.teams !== state.league.teams) {
    const names = state.draft.teams;
    const myTeam = Math.min(state.draft.myTeam, next.teams - 1);
    state.draft = newDraft(next, myTeam);
    state.draft.teams = state.draft.teams.map((t, i) => names[i] ?? t);
  } else if (shapeChanged) {
    state.draft = { ...state.draft, picks: [] };
  }
  state.league = next;
  fillSetup();
  render();
}

const LAST_CATEGORY = 'Values need at least one category, so the last one stays ticked.';
form.addEventListener('change', (e) => {
  const name = e.target.name;
  if (name === 'myTeam') {
    const old = state.draft.myTeam;
    const i = Number(e.target.value);
    const teams = state.draft.teams.map((t, j) => {
      if (j === old && t.name === 'My team') return { name: `Team ${j + 1}` };
      if (j === i && t.name === `Team ${i + 1}`) return { name: 'My team' };
      return t;
    });
    state.draft = { ...state.draft, myTeam: i, teams };
    fillSetup();
    render();
  } else if (name === 'cat') {
    const picked = [...form.querySelectorAll('input[name="cat"]:checked')].map((x) => x.value);
    // Values need at least one category, so the last one stays ticked, and says why.
    if (!picked.length) {
      e.target.checked = true;
      return showSetupProblem({ message: LAST_CATEGORY });
    }
    if ($('setup-msg').textContent === LAST_CATEGORY) showSetupProblem(null); // leave other fields' problems up
    // All 9 is the default; store null so it reads as "standard 9-cat".
    state.league = { ...state.league, categories: picked.length === CATEGORIES.length ? null : picked };
    render();
  } else if (name === 'source') {
    state.source = e.target.value;
    render();
  } else if (name === 'fit') {
    state.fit = e.target.checked;
    render();
  } else if (['budget', 'teams', 'rosterSize', 'minGames'].includes(name)) {
    clearTimeout(typing);
    onLeagueChange();
  }
});
form.addEventListener('submit', (e) => e.preventDefault());
// Apply number fields as the user types, so by the time the field blurs (say, on a
// click in the player table) there is nothing left to re-render.
let typing;
// Teams and roster spots can clear the draft, so they wait for Enter or leaving the field.
form.addEventListener('input', (e) => {
  if (!['budget', 'minGames'].includes(e.target.name)) return;
  clearTimeout(typing);
  typing = setTimeout(() => onLeagueChange({ quiet: true }), 700);
});

$('yahoo-defaults').addEventListener('click', () => {
  for (const k of ['teams', 'rosterSize', 'minGames']) form.elements[k].value = YAHOO_DEFAULTS[k];
  form.elements.budget.value = YAHOO_DEFAULTS.budget;
  state.league = { ...state.league, categories: null }; // Yahoo's default is 9-cat
  onLeagueChange();
  fillSetup();
  render();
});

$('reset-draft').addEventListener('click', () => {
  if (state.draft.picks.length && !confirm(`Clear all ${state.draft.picks.length} picks? Team names and league settings stay.`)) return;
  state.draft = { ...state.draft, picks: [] };
  logMsg('Draft cleared.', 'ok');
  render();
});

// ---------- my values (ADR 0011) ----------
// Sets one player's dollar value (never his stats); everyone else re-prices
// around it. Returns false, with the reason shown, when it can't.
function setMyValue(id, n) {
  const l = state.league;
  const most = l.budget - l.rosterSize + 1; // the most any one team can bid
  const others = Object.entries(state.myValues).filter(([k]) => k !== id);
  const room = myValueRoom(l, others.length + 1) - others.reduce((a, [, v]) => a + v, 0);
  if (!id || !Number.isInteger(n) || n < 1) return logMsg('Enter a whole-dollar value of $1 or more.', 'error'), false;
  if (n > Math.min(most, room)) {
    return logMsg(n > most ? `No team can bid more than ${money(most)} in this league.` : `Your values would leave less than $1 for other roster spots. The most you can set here is ${money(room)}.`, 'error'), false;
  }
  state.myValues = { ...state.myValues, [id]: n };
  save();
  render();
  renderMyValuesStatus();
  logMsg(`Set your value for ${getValued().find((p) => p.id === id)?.name ?? 'him'} to ${money(n)}. Other prices were re-shared around it.`);
  return true;
}
// A value typed on the board or the card: read as whole dollars, or refused with the reason.
function setTypedValue(id, text) {
  const typed = parseDollars(text);
  if (typed.error) return logMsg(`My value: ${typed.error}`, 'error'), false;
  return setMyValue(id, typed.value);
}
function clearMyValue(id) {
  const { [id]: _, ...rest } = state.myValues;
  state.myValues = rest;
  save();
  render();
  renderMyValuesStatus();
  logMsg(`Cleared your value for ${getValued().find((p) => p.id === id)?.name ?? 'him'}. He is priced from the data again.`);
}
$('my-value-form').addEventListener('submit', (e) => {
  e.preventDefault();
  setTypedValue(state.selected, $('my-value').value);
});
$('my-value-clear').addEventListener('click', () => clearMyValue(state.selected));

// Editing the Value column right on the board, like a spreadsheet: click or
// press Enter on a value, type, then Enter or Tab saves and moves to the next
// row (Shift goes back), Escape cancels, and an emptied box clears it.
const valueCell = (id) => $('players-body').querySelector(`tr[data-id="${CSS.escape(id)}"] td.val[data-edit]`);
function editValueCell(target) {
  if (target.querySelector('input')) return;
  const id = target.closest('tr').dataset.id;
  // Close any other open box first; saving it re-renders the board.
  $('players-body').querySelector('td.val input')?.blur();
  const td = valueCell(id);
  if (!td) return;
  const p = getValued().find((x) => x.id === id);
  if (!p) return;
  const start = p.mine ? String(state.myValues[id]) : p.value >= 0.5 ? String(Math.round(p.value)) : '';
  // A text box, not a number box: the browser's number box drops a comma, so "1,5" became $15.
  const input = el('input', { inputmode: 'numeric', autocomplete: 'off', value: start, 'aria-label': `My value for ${p.name}` });
  td.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (move) => {
    if (done) return;
    done = true;
    // The next row is found before saving, as saving can re-sort the board.
    const rows = [...$('players-body').querySelectorAll('td.val[data-edit]')];
    const next = move ? rows[rows.indexOf(td) + move]?.closest('tr').dataset.id : null;
    const text = input.value.trim();
    if (text === start) render(); // unchanged: never pins a player just for visiting him
    else if (!text) (p.mine ? clearMyValue(id) : render());
    else if (!setTypedValue(id, text)) {
      // Refused (the reason is shown): stay on him to fix it, unless he clicked away.
      render();
      if (move && valueCell(id)) editValueCell(valueCell(id));
      return;
    }
    if (next && valueCell(next)) editValueCell(valueCell(next));
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      done = true;
      e.preventDefault();
      render();
      valueCell(id)?.focus();
    }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); finish(e.shiftKey ? -1 : 1); }
  });
  input.addEventListener('blur', () => finish(0));
}
$('players-body').addEventListener('keydown', (e) => {
  const td = e.target.closest?.('td.val[data-edit]');
  if (td && e.target === td && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); editValueCell(td); }
});

// ---------- how it works ----------
// Opens by itself on a first visit only; "How it works" reopens it any time.
const HELP_SEEN = 'cap-drafter:help-seen';
$('help-open').addEventListener('click', () => $('help').showModal());
$('help').addEventListener('close', () => {
  try { localStorage.setItem(HELP_SEEN, '1'); } catch { /* storage blocked: it shows again next time */ }
});
// The tour: one real control at a time, in the order they're used in a draft.
// Steps that open or scroll something put it back when the tour ends.
$('help-tour').addEventListener('click', () => {
  $('help').close();
  const setup = $('setup');
  const setupWasOpen = setup.open;
  const wrap = document.querySelector('.board .table-wrap');
  const boardLeft = wrap.scrollLeft;
  // Open League setup first: a control inside a closed panel isn't visible, so the tour would pass it over.
  setup.open = true;
  const connected = !!state.yahoo;
  startTour([
    { target: () => setup, before: () => { setup.open = true; }, text: 'Start here. Match your league\'s budget, teams, roster spots and categories.' },
    { target: () => $('yahoo-import'), before: () => { setup.open = true; }, text: connected
      ? 'Import another Yahoo league here, or Disconnect to go back to your own setup. Nothing from Yahoo is saved.'
      : 'On Yahoo? Connect it to fill in your league\'s budget, teams, roster spots and categories for you. Nothing from Yahoo is saved.' },
    { target: () => $('search'), text: 'When a player is nominated, type his name here and press Enter. That puts him on the block.' },
    { target: () => document.querySelector('#block .b-bid'), text: 'Bid to: the most to pay for the player on the block. It\'s what he\'s worth to your team, capped by what you can afford.' },
    { target: () => $('log-form'), text: 'When he sells, enter the price and the team that bought him. Every price updates for the money and spots left.' },
    // The board's first column sticks while it scrolls sideways, so start it at the left edge.
    { target: () => document.querySelector('#players-body td.val[data-edit]'), before: () => { wrap.scrollLeft = 0; }, text: 'Disagree with a price? Click it to set your own. Everyone else re-prices around it.' },
  ], {
    returnFocus: $('help-open'),
    onEnd: () => { setup.open = setupWasOpen; wrap.scrollLeft = boardLeft; },
  });
});
function welcome() {
  let seen = false;
  try { seen = localStorage.getItem(HELP_SEEN) === '1'; } catch { /* treat as a first visit */ }
  // Not over a running tour: the tour makes the page inert, which would trap the dialog.
  if (!seen && !$('help').open && !document.querySelector('.tour')) $('help').showModal();
}

$('csv-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const status = $('csv-status');
  const { players: rows, errors } = projectionsFromCsv(await file.text());
  if (!rows.length) {
    status.textContent = errors[0] ?? 'No players found in that file.';
    status.classList.add('error');
    return;
  }
  state.csv = { name: file.name, players: rows };
  state.source = 'csv';
  fillSetup();
  if (errors.length) {
    status.textContent = `Loaded ${rows.length} players. Skipped ${errors.length}: ${errors.slice(0, 2).join(' ')}${errors.length > 2 ? ' …' : ''}`;
  }
  render();
});

// ---------- logging picks ----------
const optionLabel = (p) => `${p.name}${p.team ? ` (${p.team === 'FA' ? 'free agent' : p.team})` : ''}`;

function logMsg(text, kind = '', ...extra) {
  const m = $('log-msg');
  m.replaceChildren(text, ...extra);
  m.className = `log-msg ${kind}`;
}

// A name not in the data is only logged by name after a second Enter on the same text.
let unknownPending = '';

function pickSuggestion(p) {
  $('log-player').value = optionLabel(p);
  logMsg(`${p.name} selected. Check the price and team, then press Enter.`);
  ($('log-price').value ? $('log-team') : $('log-price')).focus();
}

function resolvePlayer(text, byId) {
  const drafted = new Set(state.draft.picks.map((p) => p.playerId));
  const r = findPlayer(text, [...byId.values()], { drafted, label: optionLabel });
  if (!r) return { error: 'Type the player who was sold.' };
  if (r.kind === 'player') return { playerId: r.player.id, name: r.player.name };
  if (r.kind === 'suggest') return { suggest: r.options };
  // Not in the data (a rookie, or a typo). It still costs money and a roster spot,
  // so it is logged by name, but only once the user confirms the spelling.
  const t = text.trim();
  if (unknownPending !== t) {
    unknownPending = t;
    return { error: `“${t}” isn’t in the player data. Check the spelling, or press Enter again to log him by name (for a rookie).` };
  }
  return { playerId: customId(t), name: t, custom: true };
}

$('log-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const { byId } = derive();
  const who = resolvePlayer($('log-player').value, byId);
  const typedPrice = parseDollars($('log-price').value);
  const price = typedPrice.value;
  const team = Number($('log-team').value);
  if (state.draft.picks.length >= state.league.teams * state.league.rosterSize) return logMsg('The draft is over: every roster is full.', 'error');
  if (who.error) return logMsg(who.error, 'error');
  if (who.suggest) {
    if (who.suggest.length === 1) {
      $('log-player').value = optionLabel(who.suggest[0]);
      return logMsg(`Did you mean ${optionLabel(who.suggest[0])}? Press Enter again to log him.`, 'error');
    }
    return logMsg('Which player? ', 'error', ...who.suggest.flatMap((p, i) => [i ? ' ' : '',
      el('button', { type: 'button', class: 'suggest', onclick: () => pickSuggestion(p) }, optionLabel(p))]));
  }
  if (typedPrice.error) return logMsg(`Price: ${typedPrice.error}`, 'error');
  unknownPending = '';
  const pick = { playerId: who.playerId, name: who.name, price, team };
  const error = checkPick(state.draft, state.league, pick);
  if (error) return logMsg(error, 'error');
  state.draft = addPick(state.draft, state.league, pick);
  const teamName = state.draft.teams[team].name;
  logMsg(`${who.name} to ${teamName} for ${money(price)}.${who.custom ? ' Not in the player data, so logged by name only.' : ''}`, 'ok');
  $('log-player').value = '';
  $('log-price').value = '';
  state.selected = null;
  state.teamChosen = false; // the next sale needs its buyer chosen afresh
  render();
  $('log-player').focus();
});

// A typed name that matches one player puts him on the block, as a click on his row does.
$('log-player').addEventListener('input', () => {
  const { byId } = derive();
  const drafted = new Set(state.draft.picks.map((p) => p.playerId));
  const r = findPlayer($('log-player').value, [...byId.values()], { drafted, label: optionLabel });
  const id = r?.kind === 'player' ? r.player.id : null;
  if (id === state.selected || (!id && !state.selected)) return;
  state.selected = id;
  render();
});

$('log-team').addEventListener('change', () => { state.teamChosen = $('log-team').value !== ''; });
// Enter on the team list logs the pick, like Enter in the name or price box.
$('log-team').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  state.teamChosen = $('log-team').value !== '';
  $('log-form').requestSubmit();
});
// The browser blocks an empty or bad price/team itself; say why in the message line.
$('log-form').addEventListener('invalid', (e) => {
  const why = { 'log-price': 'Enter the price he sold for (whole dollars, $1 or more).', 'log-team': 'Choose the team that bought him.', 'log-player': 'Type the player who was sold.' };
  logMsg(why[e.target.id] ?? 'Check the pick.', 'error');
}, true);

// Rows are picked on mousedown, before any open edit (a team name, a setting)
// blurs and re-renders the table, so the row under the pointer is the one chosen.
$('players-body').addEventListener('mousedown', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr || e.button !== 0) return;
  // The Value cell edits that player's dollar value instead (ADR 0011).
  const valueCell = e.target.closest('td.val[data-edit]');
  if (valueCell) {
    if (e.target.tagName !== 'INPUT') { e.preventDefault(); editValueCell(valueCell); }
    return;
  }
  e.preventDefault(); // focus moves to the price box below, not to the row
  const { board, live, me } = derive();
  const p = board.find((x) => x.id === tr.dataset.id);
  if (!p || state.draft.picks.some((pk) => pk.playerId === p.id)) return;
  state.selected = p.id;
  $('log-player').value = optionLabel(p);
  $('log-price').focus();
  render();
});

// ---------- board ----------
function teamLabel(p) {
  const team = p.team === 'FA' ? 'Free agent' : p.team;
  return [team, p.pos].filter(Boolean).join(' · ');
}

const COLUMNS = [
  { key: 'rank', label: 'Rk', cls: 'rk', title: 'Pre-draft rank' },
  { key: 'name', label: 'Player', cls: 'player' },
  { key: 'value', label: 'Value', cls: 'val', title: 'Pre-draft dollar value' },
  { key: 'live', label: 'Live', cls: 'live', title: 'Value re-priced with the money and spots left' },
  { key: 'bid', label: 'Bid to', cls: 'bid', title: 'Live, adjusted for your roster’s needs, capped by your max bid' },
  'CATS',
  { key: 'total', label: 'Total', cls: 'sep', title: 'Sum of category z-scores' },
  { key: 'gp', label: 'GP', title: 'Games played' },
  { key: 'mpg', label: 'MPG', title: 'Minutes per game' },
];
// Category columns follow the league's categories.
const columns = () => COLUMNS.flatMap((c) => (c === 'CATS'
  ? cats().map((k, i) => ({ key: `z.${k.key}`, label: k.label, cls: `cat${i === 0 ? ' sep' : ''}`, title: `${k.label} z-score` }))
  : [c]));

function sortValue(row, key) {
  if (key === 'name') return fold(row.p.name);
  if (key === 'live') return row.live;
  if (key === 'bid') return row.bid;
  if (key.startsWith('z.')) return row.p.z?.[key.slice(2)] ?? -Infinity;
  if (key === 'rank') return row.p.rank ?? Infinity;
  return row.p[key] ?? -Infinity;
}

function renderHead() {
  const { key, dir } = state.sort;
  $('players-head').replaceChildren(...columns().map((c) => el('th', {
    class: c.cls, scope: 'col', title: c.title,
    'aria-sort': c.key === key ? (dir < 0 ? 'descending' : 'ascending') : null,
  }, el('button', {
    type: 'button',
    onclick: () => {
      state.sort = c.key === key ? { key, dir: -dir } : { key: c.key, dir: c.key === 'name' || c.key === 'rank' ? 1 : -1 };
      render();
    },
  }, c.label, c.key === key ? el('span', { class: `caret ${dir < 0 ? 'down' : 'up'}`, 'aria-hidden': 'true' }) : ''))));
}

// "under 60 games as a regular in 2024-25 (47) and 2025-26 (42)" (ADR 0013)
const seasonLabel = (s) => `${s}-${String(s + 1).slice(2)}`;
function missedText(p) {
  const short = shortSeasons(p).map(([s, gp]) => `${seasonLabel(s)} (${gp})`);
  const joined = short.length > 1 ? `${short.slice(0, -1).join(', ')} and ${short.at(-1)}` : short[0];
  return `under ${DURABILITY.games} games as a regular in ${joined}`;
}

const searchHit = (p, q) => !q || fold(`${p.name} ${(p.aliases ?? []).join(' ')} ${p.team ?? ''} ${p.pos ?? ''}`).includes(q);

let lastLive = new Map(); // player id → the rounded live price last shown
function renderBoard({ v, board, live, me, fit, repriced }) {
  const drafted = new Map(state.draft.picks.map((p) => [p.playerId, p]));
  const q = fold(state.query.trim());
  let rows = board
    .filter((p) => state.showDrafted || !drafted.has(p.id))
    .filter((p) => searchHit(p, q))
    .map((p) => {
      const lv = live.prices.get(p.id) ?? 0;
      return { p, live: lv, bid: drafted.has(p.id) || lv < 0.5 ? 0 : bidCeiling(fit.worth(p), me), pick: drafted.get(p.id) };
    });
  let { key, dir } = state.sort;
  // A sort on a column that isn't shown (a category no longer scored, say) goes back to Live.
  if (!columns().some((c) => c.key === key)) ({ key, dir } = state.sort = { key: 'live', dir: -1 });
  rows.sort((a, b) => {
    const x = sortValue(a, key), y = sortValue(b, key);
    return (x < y ? -1 : x > y ? 1 : 0) * dir || (a.p.rank ?? 1e9) - (b.p.rank ?? 1e9) || fold(a.p.name).localeCompare(fold(b.p.name));
  });
  const total = rows.length;
  rows = rows.slice(0, 400); // plenty for a draft; keeps re-renders instant
  $('board-count').textContent = `${total} ${state.showDrafted ? 'players' : 'available'}`;
  const shown = new Map(board.map((p) => [p.id, Math.round(live.prices.get(p.id) ?? 0)]));
  const before = lastLive;
  const moved = (id) => repriced && before.has(id) && before.get(id) !== shown.get(id);
  lastLive = shown;

  const body = $('players-body');
  if (!rows.length) {
    body.replaceChildren(el('tr', { class: 'empty' }, el('td', { colspan: columns().length }, v.length ? 'No players match.' : 'No players meet the minimum games.')));
    return;
  }
  body.replaceChildren(...rows.map(({ p, live: lv, bid, pick }) => {
    const delta = lv >= 1 && p.value >= 1 ? Math.round(lv) - Math.round(p.value) : 0;
    const relit = !pick && moved(p.id);
    const liveCell = pick
      ? el('td', { class: 'live' }, money(pick.price))
      : el('td', { class: relit ? 'live relit' : 'live' }, lv >= 0.5 ? money(lv) : '—',
        delta ? el('span', { class: `delta ${delta > 0 ? 'up' : 'down'}` }, `${delta > 0 ? '+' : '−'}${Math.abs(delta)}`) : null);
    return el('tr', {
      class: [pick ? 'drafted' : '', state.selected === p.id ? 'picked' : ''].join(' ').trim() || null,
      'data-id': p.id,
      title: pick ? `Drafted by ${state.draft.teams[pick.team].name} for ${money(pick.price)}` : null,
    },
    el('td', { class: 'rk' }, p.rank ?? '—'),
    el('td', { class: 'player', title: p.aliases?.length ? `Also listed as ${p.aliases.join(', ')}` : null },
      el('span', { class: 'nm' }, p.name), el('span', { class: 'meta' }, teamLabel(p)),
      p.rookie ? el('span', { class: 'tag', title: p.estimate ? `No NBA stats yet: valued from his draft slot (#${p.estimate.lo}–${p.estimate.hi})` : 'Undrafted, with no NBA stats: no estimate' }, p.pick ? `Rookie · #${p.pick}` : 'Rookie')
        : p.added ? el('span', { class: 'tag', title: 'On a 2026-27 roster, with no 2025-26 stats to value' }, 'No 2025-26 stats')
        : !p.z ? el('span', { class: 'tag', title: `Played fewer than the ${state.league.minGames} games needed to be valued` }, `${p.gp} GP`)
          : p.missesGames ? el('span', { class: 'tag', title: `Value cut ${DURABILITY.discount * 100}% above replacement: ${missedText(p)}` }, 'Missed games') : null),
    (p.z || p.rookie) && !pick
      ? el('td', { class: p.mine ? 'val mine' : 'val', 'data-edit': '', tabindex: 0, title: p.mine ? 'Your value. Click to change; empty it to clear.' : 'Click to set your own value' }, p.value >= 0.5 ? money(p.value) : '—')
      : el('td', { class: p.mine ? 'val mine' : 'val' }, p.value >= 0.5 ? money(p.value) : '—'),
    liveCell,
    el('td', { class: relit ? 'bid relit' : 'bid' }, bid ? money(bid) : ''),
    ...cats().map((c, i) => (p.z
      ? el('td', { class: `cat ${zClass(p.z[c.key])}${i === 0 ? ' sep' : ''}` }, fmtZ(p.z[c.key]))
      : el('td', { class: `cat${i === 0 ? ' sep' : ''}` }, ''))),
    el('td', { class: 'sep' }, p.z ? fmtZ(p.total) : '—'),
    el('td', {}, p.added ? '—' : p.gp),
    el('td', {}, p.mpg ? p.mpg.toFixed(1) : '—'));
  }));
  if (total > rows.length) {
    body.append(el('tr', { class: 'empty' }, el('td', { colspan: columns().length }, `Showing the first ${rows.length} of ${total}. Filter to find others.`)));
  }
}

// ---------- side panels ----------
function renderMe({ me, byId, v, teams, board }) {
  const mine = me.picks.map((pk) => ({ pick: pk, p: byId.get(pk.playerId) }));
  const valuedById = new Map(v.map((p) => [p.id, p]));
  const totals = categoryTotals(mine.map((m) => valuedById.get(m.pick.playerId)).filter(Boolean), cats());
  const scale = Math.max(4, ...Object.values(totals).map(Math.abs));

  const roster = el('ul', { class: 'roster' },
    mine.map(({ pick, p }) => el('li', {},
      el('span', {}, pick.name ?? p?.name ?? pick.playerId, p?.team ? el('span', { class: 'hint' }, ` ${p.team}`) : null),
      el('span', { class: 'price' }, money(pick.price)))),
    me.open > 0 ? el('li', {}, el('span', { class: 'open' }, `${me.open} open spot${me.open === 1 ? '' : 's'}`), el('span', { class: 'hint' }, '$1+ each')) : null);

  // The categories to chase (shortest first) and the ones already covered.
  const list = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0]);
  const ranked = cats().map((c) => ({ label: c.label, z: totals[c.key] })).sort((a, b) => a.z - b.z);
  const short = ranked.filter((c) => c.z < 0.5).slice(0, 2).map((c) => c.label);
  const strong = ranked.filter((c) => c.z >= 1).reverse().slice(0, 2).map((c) => c.label);
  const readout = [short.length ? `Short in ${list(short)}.` : '', strong.length ? `Strongest in ${list(strong)}.` : ''].filter(Boolean).join(' ');

  // On a wide screen the room sits under My team, so no tab switch is needed mid-bid.
  const room = el('div', { class: 'room-wide' },
    el('p', { class: 'panel-h' }, 'The room'),
    el('table', { class: 'teams' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Team'), el('th', { scope: 'col' }, 'Left'), el('th', { scope: 'col' }, 'Open'), el('th', { scope: 'col', title: 'Most this team can bid right now' }, 'Max bid'))),
      el('tbody', {}, teams.map((t) => el('tr', { class: t.index === state.draft.myTeam ? 'mine' : null },
        el('td', {}, t.name), el('td', {}, money(t.left)), el('td', {}, t.open), el('td', {}, t.open ? money(t.maxBid) : '—'))))));

  const catBars = el('div', { class: 'cats' }, cats().flatMap((c) => {
    const z = totals[c.key];
    const w = (Math.min(Math.abs(z), scale) / scale) * 50;
    const bar = el('span', { class: `bar ${z >= 0 ? 'pos' : 'neg'}` });
    bar.style.width = `${w}%`;
    bar.style.left = z >= 0 ? '50%' : `${50 - w}%`;
    return [el('span', { class: 'lbl' }, c.label), el('span', { class: 'track' }, bar), el('span', { class: 'num' }, fmtZ(z))];
  }));

  // How many strong players are left in each category, scarce ones lit.
  const drafted = new Set(state.draft.picks.map((pk) => pk.playerId));
  const supply = categorySupply(board.filter((p) => !drafted.has(p.id)), supplyCats());
  const supplyRow = el('div', { class: 'supply' }, supplyCats().map((c) => el('span', { class: supply[c.key] <= SCARCE_LEFT ? 'scarce' : null },
    el('small', {}, c.label), String(supply[c.key]))));
  supplyRow.style.setProperty('--n', supplyCats().length);

  $('panel-me').replaceChildren(...[
    el('p', { class: 'panel-sum' }, `${money(me.left)} left · ${me.open} open`),
    mine.length ? el('p', { class: 'readout' }, readout || 'No category stands out yet.') : null,
    mine.length ? catBars : el('p', { class: 'empty-note' }, 'Your category strengths appear here once you buy players.'),
    mine.length ? el('p', { class: 'cats-note' }, 'Sum of your players’ z-scores. Short and red bars are categories to target, or to punt.') : null,
    el('p', { class: 'panel-h' }, 'Strong players left'),
    supplyRow,
    el('p', { class: 'cats-note' }, `Undrafted players with a z-score of 1 or more. Lit at ${SCARCE_LEFT} or fewer.`),
    el('p', { class: 'panel-h' }, 'Roster'),
    roster,
    room,
  ].filter(Boolean));
}

function renderTeams({ teams }) {
  $('panel-teams').replaceChildren(el('table', { class: 'teams' },
    el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Team'), el('th', { scope: 'col' }, 'Left'), el('th', { scope: 'col' }, 'Open'), el('th', { scope: 'col', title: 'Most this team can bid right now' }, 'Max bid'))),
    el('tbody', {}, teams.map((t) => el('tr', { class: t.index === state.draft.myTeam ? 'mine' : null },
      el('td', {}, el('input', {
        value: t.name, 'aria-label': `Name for team ${t.index + 1}`, maxlength: 40,
        onchange: (e) => {
          const name = e.target.value.trim() || `Team ${t.index + 1}`;
          state.draft = { ...state.draft, teams: state.draft.teams.map((x, i) => (i === t.index ? { name } : x)) };
          fillSetup();
          render();
        },
      })),
      el('td', {}, money(t.left)),
      el('td', {}, t.open),
      el('td', {}, t.open ? money(t.maxBid) : '—'))))));
}

function renderPicks() {
  const picks = state.draft.picks;
  $('pick-count').textContent = picks.length ? `(${picks.length})` : '';
  $('panel-picks').replaceChildren(picks.length
    ? el('ul', { class: 'roster' }, [...picks].reverse().map((pk, i) => el('li', {},
      el('span', {}, `${picks.length - i}. ${pk.name ?? pk.playerId}`, el('span', { class: 'hint' }, ` → ${state.draft.teams[pk.team]?.name ?? '?'}`)),
      el('span', {}, el('span', { class: 'price' }, money(pk.price)), ' ',
        el('button', {
          type: 'button', class: 'quiet', 'aria-label': `Undo ${pk.name}`,
          onclick: () => { state.draft = removePick(state.draft, pk.playerId); logMsg(`Removed ${pk.name}.`, 'ok'); render(); },
        }, 'Undo')))))
    : el('p', { class: 'empty-note' }, 'Picks you log appear here, newest first. Undo any of them.'));
}

function selectTab(tab) {
  state.tab = tab;
  for (const t of ['me', 'teams', 'picks']) {
    $(`tab-${t}`).setAttribute('aria-selected', String(t === tab));
    $(`tab-${t}`).tabIndex = t === tab ? 0 : -1;
    $(`panel-${t}`).hidden = t !== tab;
  }
}
for (const t of ['me', 'teams', 'picks']) $(`tab-${t}`).addEventListener('click', () => { selectTab(t); save(); });
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  const order = ['me', 'teams', 'picks'];
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  const next = order[(order.indexOf(state.tab) + step + order.length) % order.length];
  selectTab(next);
  $(`tab-${next}`).focus();
});


// ---------- ticker, options, render ----------
// After a sale (or an undo) re-prices the room, figures that moved relight once.
let lastPickCount = null;
function relight(node) {
  node.classList.remove('relit');
  void node.offsetWidth; // restart the animation on an element that already ran it
  node.classList.add('relit');
}
function setFigure(id, text, repriced) {
  const node = $(id);
  if (repriced && node.textContent && node.textContent !== text) relight(node);
  node.textContent = text;
}

function renderTicker({ live, me, repriced }) {
  const total = state.league.teams * state.league.budget;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  setFigure('t-money', money(live.moneyLeft), repriced);
  $('t-money-note').textContent = `of ${money(total)}`;
  setFigure('t-slots', String(live.slotsLeft), repriced);
  $('t-slots-note').textContent = `of ${rosterSpots(state.league)}`;
  const infl = $('t-infl');
  setFigure('t-infl', state.draft.picks.length ? pct(live.inflation) : '0.0%', repriced);
  infl.title = 'Above zero: players left cost more than their pre-draft value, because others have bought bargains.';
  $('t-infl-note').textContent = !state.draft.picks.length || Math.abs(live.inflation) <= 0.005
    ? 'Players left are at their pre-draft values'
    : live.inflation > 0 ? 'Others bought bargains, so the rest cost more' : 'The room has overpaid, so the rest cost less';
  setFigure('t-mine', money(me.left), repriced);
  $('t-mine-note').textContent = plural(me.open, 'spot open', 'spots open');
  setFigure('t-max', me.open ? money(me.maxBid) : 'Full', repriced);
  $('t-max-note').textContent = me.open > 1 ? '$1 held for each other spot' : me.open === 1 ? 'Your last spot' : 'Your roster is full';
}

// The player up for bid: the one clicked on the board or typed in the pick form.
// The jersey plate: number, team and position for the player on the block.
function renderPlate(p) {
  const num = p?.jersey ?? '';
  $('pl-num').textContent = p ? num || '—' : '#';
  $('pl-num').classList.toggle('long', num.length > 1);
  $('pl-team').textContent = p?.team ?? '';
  $('pl-pos').textContent = p?.pos ?? '';
  $('b-plate').setAttribute('aria-label', p ? (num ? `Number ${num}` : 'Number unknown') : 'No player on the block');
}

function renderBlock({ board, live, me, teams, fit }) {
  const drafted = new Set(state.draft.picks.map((p) => p.playerId));
  const p = state.selected && !drafted.has(state.selected) ? board.find((x) => x.id === state.selected) : null;
  $('block').classList.toggle('empty', !p);
  // The price box hints at the bid ceiling for the player on the block, and only him.
  $('log-price').placeholder = p && (live.prices.get(p.id) ?? 0) >= 0.5 ? String(bidCeiling(fit.worth(p), me)) : '';
  renderPlate(p);
  if (!p) {
    $('b-name').textContent = 'No one on the block';
    $('b-meta').textContent = 'Type the nominated player in the board’s search box, or click his row.';
    $('b-cats').replaceChildren();
    $('b-note').textContent = '';
    $('b-scarce').hidden = true;
    $('b-flag').hidden = true;
    $('my-value-form').hidden = true;
    $('b-value').classList.remove('mine');
    $('b-value-label').textContent = 'Pre-draft';
    for (const id of ['b-value', 'b-live', 'b-bid']) $(id).textContent = '—';
    $('b-bid-note').textContent = me.open ? `Your max bid is ${money(me.maxBid)}` : 'Your roster is full';
    return;
  }
  const lv = live.prices.get(p.id) ?? 0;
  const worth = fit.worth(p);
  const bid = lv >= 0.5 ? bidCeiling(worth, me) : 0;
  $('b-name').textContent = p.name;
  $('b-meta').textContent = ['On the block', teamLabel(p), p.rank ? `#${p.rank} pre-draft` : ''].filter(Boolean).join(' · ');
  $('b-cats').style.setProperty('--n', cats().length);
  $('b-cats').replaceChildren(...(p.z ? cats().map((c) => el('span', { class: zClass(p.z[c.key]) || null }, el('small', {}, c.label), fmtZ(p.z[c.key]))) : []));
  const list = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0]);
  let note;
  if (p.rookie) {
    const e = p.estimate;
    note = e
      ? `Rookie, drafted #${p.pick}. With no NBA stats yet, his value is estimated from his draft slot: of ${e.picks} players taken #${e.lo}–${e.hi} in the ${e.classes[0]}–${e.classes[1]} drafts, ${Math.round(e.hit * 100)}% were worth a roster spot as rookies. Know more? Set your own value.`
      : 'Undrafted rookie with no NBA stats, so there’s no estimate. Set your own value to price him.';
  } else if (!p.z && !p.added) {
    note = `Only ${p.gp} games in 2025-26, under your ${state.league.minGames}-game minimum, so he has no value here. Lower the minimum to price him, or log him by name if he sells.`;
  } else if (!p.z) {
    note = 'No 2025-26 stats, so he has no value here. If he sells, log him by name to keep the budgets right.';
  } else {
    const ranked = cats().map((c) => ({ label: c.label, z: p.z[c.key] }));
    const strong = ranked.filter((c) => c.z >= 1).sort((a, b) => b.z - a.z).slice(0, 3).map((c) => c.label);
    const weak = ranked.filter((c) => c.z <= -0.75).sort((a, b) => a.z - b.z).slice(0, 2).map((c) => c.label);
    const open = teams.filter((t) => t.open > 0);
    const afford = open.filter((t) => t.maxBid >= Math.round(lv)).length;
    note = [
      strong.length ? `Strong in ${list(strong)}` : 'No standout category',
      weak.length ? `; costs you ${list(weak)}.` : '.',
      lv >= 0.5 ? ` ${afford === open.length ? 'Every team' : `${afford} of ${open.length} teams`} can still afford him at Live.` : '',
    ].join('');
  }
  if (p.missesGames) note += ` Value cut ${DURABILITY.discount * 100}% for missed games: ${missedText(p)}.`;
  // A value the user set can be moved to fit the money (ADR 0011): say so, with the figures.
  const typed = p.mine ? state.myValues[p.id] : null;
  if (typed && !p.value) note += ` Your ${money(typed)} isn’t used: you’ve priced more players than this league has roster spots.`;
  else if (typed && p.value !== typed) note += ` Your ${money(typed)} is ${p.value > typed ? 'raised' : 'lowered'} to ${money(p.value)} so the prices add up to the league’s money.`;
  if (typed && p.value && lv >= 0.5 && lv !== p.value) note += ` Live is ${money(lv)}, not ${money(p.value)}, so live prices add up to the ${money(live.moneyLeft)} left.`;
  $('b-note').textContent = note;
  // A hand-kept note (ADR 0010): context on the data, never a change to the price.
  $('b-flag').hidden = !p.note;
  $('b-flag').textContent = p.note ? `Note: ${p.note}` : '';
  // Warn when he's one of the last few strong players in a category, so a gap
  // doesn't become unfixable without the price itself being inflated.
  const supply = categorySupply(board.filter((x) => !drafted.has(x.id)), supplyCats());
  const scarce = scarceStrengths(p, supply, supplyCats());
  $('b-scarce').hidden = !scarce.length;
  $('b-scarce').textContent = scarce.length
    ? `Scarce: ${scarce.map((c) => (c.left === 1 ? `the last player strong in ${c.label}` : `one of the last ${c.left} strong in ${c.label}`)).join(' · ')}`
    : '';
  $('b-value').textContent = p.value >= 0.5 ? money(p.value) : '—';
  // Users can price a valued player themselves (ADR 0011); the rest re-share around it.
  $('b-value').classList.toggle('mine', !!p.mine);
  $('b-value-label').textContent = p.mine ? 'My value' : 'Pre-draft';
  $('my-value-form').hidden = !(p.z || p.rookie);
  if (document.activeElement !== $('my-value')) $('my-value').value = p.mine ? state.myValues[p.id] : '';
  $('my-value-clear').hidden = !p.mine;
  $('b-live').textContent = lv >= 0.5 ? money(lv) : '—';
  $('b-bid').textContent = bid ? money(bid) : '—';
  // Say what moved Bid to away from Live: my max bid, or my roster's needs.
  const fitReason = (labels, dir, w) => {
    const short = labels.every((l) => w[cats().find((c) => c.label === l).key] > 1);
    if (!labels.length) return 'fit with your roster';
    if (dir > 0 && short) return `fills ${list(labels)}, where you’re short`;
    if (dir < 0 && !labels.some((l) => w[cats().find((c) => c.label === l).key] > 1)) return `you’re already strong in ${list(labels)}`;
    return `fit with your roster (${labels.join(', ')})`;
  };
  const tilt = Math.round(worth) - Math.round(lv);
  const drivers = tilt ? fitDrivers(p, fit.replacement, fit.weights, cats(), Math.sign(tilt)).slice(0, 2) : [];
  $('b-bid-note').textContent = !me.open ? 'Your roster is full'
    : !bid ? 'Worth $1 at most here'
      : bid < Math.round(worth) ? `Capped at your ${money(me.maxBid)} max bid`
        : tilt ? `${tilt > 0 ? '+' : '−'}${money(Math.abs(tilt))} on Live: ${fitReason(drivers, tilt, fit.weights)}`
          : `Live price, under your ${money(me.maxBid)} max`;
}

function renderSold() {
  const picks = state.draft.picks;
  const strip = $('sold-strip');
  strip.hidden = !picks.length;
  const SHOWN = 6;
  const more = picks.length - SHOWN;
  strip.replaceChildren(el('span', { class: 'b-label' }, 'Sold'),
    ...[...picks].reverse().slice(0, SHOWN).map((pk) => el('span', {}, `${pk.name ?? pk.playerId} `, el('b', {}, money(pk.price)),
      el('span', { class: 'to' }, ` ${state.draft.teams[pk.team]?.name ?? '?'}`))),
    // replaceChildren() prints null as the text "null", so the button is left out instead.
    ...(more > 0 ? [el('button', { type: 'button', class: 'more', onclick: () => { selectTab('picks'); save(); $('tab-picks').focus(); } }, `+${more} more in Picks`)] : []));
}

function renderOptions({ byId, teams }) {
  const drafted = new Set(state.draft.picks.map((p) => p.playerId));
  const avail = [...byId.values()].filter((p) => !drafted.has(p.id)).sort((a, b) => (a.rank ?? 9999) - (b.rank ?? 9999) || fold(a.name).localeCompare(fold(b.name)));
  // Aliases are offered too, so typing "Doncic" still suggests Dončić.
  const teamOf = (p) => optionLabel(p).slice(p.name.length);
  $('player-options').replaceChildren(...avail.flatMap((p) => [
    el('option', { value: optionLabel(p) }),
    ...(p.aliases ?? []).map((a) => el('option', { value: `${a}${teamOf(p)}`, label: `${optionLabel(p)}` })),
  ]));
  const sel = $('log-team');
  const current = state.teamChosen ? sel.value : '';
  sel.replaceChildren(el('option', { value: '' }, 'Who bought him?'),
    ...teams.map((t) => el('option', { value: t.index, disabled: t.open <= 0 }, `${t.name}${t.open > 0 ? ` (max ${money(t.maxBid)})` : ' (full)'}`)));
  sel.value = current !== '' && teams[current]?.open > 0 ? current : '';
  sel.required = teams.some((t) => t.open > 0); // once every roster is full, let the submit say so
}

function render() {
  const d = derive();
  d.repriced = lastPickCount !== null && lastPickCount !== state.draft.picks.length;
  lastPickCount = state.draft.picks.length;
  renderHead();
  renderBoard(d);
  renderTicker(d);
  renderBlock(d);
  renderSold();
  renderOptions(d);
  renderMe(d);
  renderTeams(d);
  renderPicks();
  renderYahoo();
  setupSummary();
  selectTab(state.tab);
  save();
}

// The search box doubles as the nomination box: a name that matches one player
// puts him on the block, and Enter nominates the top row and moves on to the price.
function nominate(p) {
  state.selected = p.id;
  $('log-player').value = optionLabel(p);
}
$('search').addEventListener('input', (e) => {
  state.query = e.target.value;
  const { board, byId } = derive();
  const drafted = new Set(state.draft.picks.map((p) => p.playerId));
  const q = fold(state.query.trim());
  const exact = q ? findPlayer(state.query, [...byId.values()], { drafted, label: optionLabel }) : null;
  const hits = q ? board.filter((p) => !drafted.has(p.id) && searchHit(p, q)) : [];
  if (exact?.kind === 'player') nominate(exact.player);
  else if (hits.length === 1) nominate(hits[0]);
  render();
});
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.query) {
    e.target.value = state.query = '';
    render();
    return;
  }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const tr = $('players-body').querySelector('tr[data-id]:not(.drafted)');
  const p = tr && derive().board.find((x) => x.id === tr.dataset.id);
  if (!p) return;
  nominate(p);
  render();
  $('log-price').focus();
});
$('show-drafted').addEventListener('change', (e) => { state.showDrafted = e.target.checked; render(); });

// ---------- Yahoo: import a league's settings (ADR 0005, 0014) ----------
// Yahoo has approved reading league settings, not draft results, so there is no
// live sync yet: picks are still logged by hand. Yahoo's data is held in this
// page only, never saved, and the footer credits Yahoo while it's shown.
async function getJson(url, init) {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  const body = (await res.json().catch(() => null)) ?? {};
  if (!res.ok) {
    const err = new Error(body.message || body.error || `HTTP ${res.status}`);
    err.code = body.error;
    throw err;
  }
  return body;
}

// fromYahoo: the message shows Yahoo data (a league's name), so Yahoo is credited.
function yahooMsg(text, kind = '', { fromYahoo = false } = {}) {
  // Any failure that leaves this tab without a league lets the lock go, so
  // another tab isn't told a league is open here. (No-op while connected.)
  if (kind === 'error') dropYahooLock();
  const m = $('yahoo-status');
  m.textContent = text;
  m.className = `yahoo-status ${kind}`;
  yahooOnScreen = fromYahoo;
  renderYahoo();
}

// Only one tab at a time holds a Yahoo league, so two tabs can't overwrite each
// other's saved picks. The browser releases the lock when the tab closes, and
// nothing is stored. Browsers without Web Locks simply aren't limited.
let releaseYahooLock = null;
let lockRequest = null; // a request in flight, shared by a double click
function takeYahooLock() {
  if (releaseYahooLock || !navigator.locks) return Promise.resolve(true);
  lockRequest ??= new Promise((resolve) => {
    navigator.locks.request('cap-drafter:yahoo', { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(false);
      return new Promise((release) => { releaseYahooLock = release; resolve(true); });
    }).catch(() => resolve(true));
  }).finally(() => { lockRequest = null; });
  return lockRequest;
}
function dropYahooLock() {
  if (state.yahoo || !releaseYahooLock) return;
  releaseYahooLock();
  releaseYahooLock = null;
}
const LOCKED_MSG = 'A Yahoo league is already open in another tab. Use that tab, or disconnect it there first.';

// One Connect or Import runs at a time: a second click while one is loading is
// ignored, so a failure in one can't let the lock go under the other.
// Disconnect bumps yahooRun, so a Connect or Import still loading when it's
// clicked is dropped at its next step, and a new Connect can start at once.
let yahooRun = 0;
let busyRun = null;
let signingIn = false; // on the way to Yahoo's sign-in page: Disconnect stops it
// Back from the browser's cache, the trip is over.
addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  signingIn = false;
  if (/^Taking you to Yahoo/.test($('yahoo-status').textContent)) yahooMsg('');
});
const stale = (run) => run !== yahooRun;
// A run Disconnect cancelled lets the lock go, unless a newer Connect holds it.
const abandon = (run) => { if (busyRun === run) dropYahooLock(); };
const oneAtATime = (fn) => async (...args) => {
  if (busyRun === yahooRun) return;
  const run = busyRun = yahooRun;
  try {
    await fn(run, ...args);
  } catch {
    // Something unexpected (say, a malformed answer): say so, and let the lock go.
    if (!stale(run)) yahooMsg('Something went wrong talking to Yahoo. Try again.', 'error');
  } finally {
    if (busyRun === run) busyRun = null;
  }
};

async function startYahooImport(run) {
  if (!(await takeYahooLock())) return yahooMsg(LOCKED_MSG, 'error');
  if (stale(run)) return abandon(run);
  yahooMsg('Checking your Yahoo sign-in…');
  let s;
  try {
    s = await getJson('/api/yahoo/session');
  } catch {
    if (stale(run)) return abandon(run);
    return yahooMsg('Connecting Yahoo needs the hosted app; it isn’t available on this local preview.', 'error');
  }
  if (stale(run)) return abandon(run);
  if (!s.configured) return yahooMsg('Yahoo sign-in isn’t set up on this server yet.', 'error');
  if (!s.signedIn) {
    // The lock goes now (unless a league is connected): if the trip is stopped,
    // nothing is left holding it. Coming back takes it again.
    dropYahooLock();
    yahooMsg('Taking you to Yahoo to sign in…');
    signingIn = true;
    location.href = '/api/auth/login';
    return;
  }
  await chooseLeague(run);
}

async function chooseLeague(run) {
  if (!(await takeYahooLock())) return yahooMsg(LOCKED_MSG, 'error');
  if (stale(run)) return abandon(run);
  yahooMsg('Loading your Yahoo leagues…');
  let leagues;
  try {
    ({ leagues } = await getJson('/api/yahoo/leagues'));
  } catch (err) {
    return stale(run) ? abandon(run) : yahooFailed(err);
  }
  if (stale(run)) return abandon(run);
  if (!leagues.length) return yahooMsg('No NBA leagues found on your Yahoo account for this season.', 'error');
  if (leagues.length === 1) return importLeague(run, leagues[0].key);
  yahooMsg(`You're in ${leagues.length} leagues. Pick one to import.`);
  const status = { predraft: 'Draft not started', draft: 'Drafting now', postdraft: 'Draft done' };
  // Leagues drafting now come first, then those still to draft.
  const order = { draft: 0, predraft: 1, postdraft: 2 };
  const sorted = [...leagues].sort((a, b) => (order[a.draftStatus] ?? 3) - (order[b.draftStatus] ?? 3));
  $('league-options').replaceChildren(...sorted.map((l, i) => el('label', { class: 'league-option' },
    el('input', { type: 'radio', name: 'league-choice', value: l.key, checked: i === 0 }),
    el('span', {}, el('b', {}, l.name), el('span', { class: 'hint' },
      [`${l.teams} teams`, l.scoring === 'point' || l.scoring === 'headpoint' ? 'points' : 'categories', status[l.draftStatus]].filter(Boolean).join(' · '))))));
  yahooOnScreen = true;
  renderYahoo();
  endTour(); // the tour makes the page inert, which would trap the picker
  if (!$('league-picker').open) $('league-picker').showModal();
}

$('league-import').addEventListener('click', oneAtATime(async (run) => {
  const choice = document.querySelector('input[name="league-choice"]:checked');
  $('league-picker').close();
  if (choice) await importLeague(run, choice.value);
}));
$('league-cancel').addEventListener('click', () => { $('league-picker').close(); yahooMsg('Import cancelled.'); dropYahooLock(); });
$('league-picker').addEventListener('cancel', () => { yahooMsg('Import cancelled.'); dropYahooLock(); }); // Esc

async function importLeague(run, key) {
  yahooMsg('Importing league settings…');
  let league;
  try {
    ({ league } = await getJson(`/api/yahoo/league?key=${encodeURIComponent(key)}`));
  } catch (err) {
    return stale(run) ? abandon(run) : yahooFailed(err);
  }
  if (stale(run)) return abandon(run); // disconnected while it loaded
  // Hold the lock before connecting, whatever happened while this loaded. Nothing
  // below waits, so no other tab can take it before state.yahoo is set.
  if (!(await takeYahooLock())) return yahooMsg(LOCKED_MSG, 'error');
  if (stale(run)) return abandon(run);
  // Yahoo's gaps (say, no budget) are filled from the user's own setup, never
  // from the league on screen, so a value they typed stays an edit of theirs.
  const r = leagueFromYahoo(league, ownLeague());
  if (r.problem) {
    yahooMsg(`“${league.name}” can’t be imported: ${r.problem.message}`, 'error', { fromYahoo: true });
    return dropYahooLock();
  }
  const same = state.yahoo?.key === league.key;
  // Switching to another Yahoo league starts a new draft: ask before clearing picks.
  if (state.yahoo && !same && state.draft.picks.length
    && !confirm(`Importing “${league.name}” starts a new draft and clears the ${state.draft.picks.length} pick${state.draft.picks.length > 1 ? 's' : ''} logged in “${state.yahoo.name}”. Continue?`)) {
    return yahooMsg('Import cancelled. Your picks are unchanged.');
  }
  // Picks to replay: this league's own (a re-import), or those saved before a
  // refresh, once the user confirms it's that league. Settings the user changed
  // by hand while connected (say, a budget Yahoo didn't report) come back too.
  let picks = same ? state.draft.picks : [];
  let edits = same ? userEdits(state.league, state.yahoo.imported) : {};
  const pending = pendingYahooPicks;
  const what = pending && [
    pending.picks.length ? `${pending.picks.length} pick${pending.picks.length > 1 ? 's' : ''}` : '',
    Object.keys(pending.edits).length ? 'the settings you typed' : '',
  ].filter(Boolean).join(' and ');
  if (!same && what && confirm(`Restore the ${what} from before the page reloaded?`)) {
    picks = pending.picks;
    edits = pending.edits;
  }
  const withEdits = { ...r.league, ...edits };
  const usable = !leagueProblem(withEdits) && withEdits.teams === r.league.teams;
  state.league = usable ? withEdits : r.league;
  state.draft = newDraft(state.league, r.myTeam);
  state.draft.teams = r.teamNames.map((name, i) => ({ name: r.ownsTeam && i === r.myTeam ? `${name} (me)` : name }));
  // Each pick is replayed through the normal checks, so one that doesn't fit
  // this league (a team it hasn't got, money it can't spend) is dropped and said so.
  for (const p of picks) {
    try { state.draft = addPick(state.draft, state.league, p); } catch { /* doesn't fit this league */ }
  }
  const dropped = picks.length - state.draft.picks.length;
  if (dropped) logMsg(`${dropped} pick${dropped > 1 ? 's' : ''} didn’t fit this league and ${dropped > 1 ? 'weren’t' : 'wasn’t'} kept.`, 'error');
  pendingYahooPicks = null;
  state.yahoo = { key: league.key, name: league.name, warnings: r.warnings, imported: r.league };
  fillSetup();
  render();
  yahooMsg(`Imported “${league.name}”: ${state.league.teams} teams, ${money(state.league.budget)} each, ${state.league.rosterSize} spots, ${state.league.categories.length} categories. Every price is now set for this league.`, 'ok', { fromYahoo: true });
}

function yahooFailed(err) {
  const messages = {
    no_fantasy_access: 'Yahoo signed you in, but Cap Drafter’s access to fantasy leagues isn’t switched on yet. Set up your league by hand above for now.',
    not_signed_in: 'Your Yahoo sign-in has expired. Connect Yahoo again.',
  };
  if (err.code === 'rate_limited') return yahooMsg(err.message || 'Yahoo is busy right now. Try again in a minute.', 'error');
  // The server's own messages are already worded for the user; don't wrap them again.
  const own = /^Yahoo /.test(err.message ?? '');
  yahooMsg(messages[err.code] ?? (own ? err.message : `Yahoo didn't answer: ${err.message}`), 'error');
  dropYahooLock();
}

$('yahoo-import').addEventListener('click', oneAtATime(startYahooImport));
$('yahoo-disconnect').addEventListener('click', async () => {
  const logged = state.draft.picks.length;
  if (logged && !confirm(`Disconnecting puts your own setup back. The ${logged} pick${logged > 1 ? 's' : ''} logged with the Yahoo league will be cleared. Continue?`)) return;
  // The user's own setup comes back as saved, including anything another tab changed.
  // A sign-in still loading would come back and connect again, so stop it.
  if (signingIn) { window.stop(); signingIn = false; }
  state.yahoo = null;
  yahooRun++;
  state.league = { ...YAHOO_DEFAULTS };
  state.draft = newDraft(YAHOO_DEFAULTS);
  if (!load()) logMsg(UNREADABLE_MSG, 'error');
  forgetYahooPicks();
  dropYahooLock();
  fillSetup();
  render();
  yahooMsg('Disconnected from Yahoo. Your own setup is back.');
  try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* offline: forgotten here anyway */ }
});

function renderYahoo() {
  const y = state.yahoo;
  $('yahoo-import').textContent = y ? 'Import another league' : 'Connect Yahoo';
  $('yahoo-import').className = y ? 'quiet' : 'primary';
  $('yahoo-disconnect').hidden = !y;
  $('yahoo-warnings').replaceChildren(...(y?.warnings ?? []).map((w) => el('li', {}, w)));
  // Yahoo's terms: credit Yahoo Fantasy in the footer wherever its data is shown.
  $('yahoo-credit').hidden = !y && !yahooOnScreen;
}

// Sign-in comes back as /?yahoo=<status>. Act on it once, then tidy the URL.
async function handleYahooReturn() {
  const params = new URLSearchParams(location.search);
  const status = params.get('yahoo');
  const reason = params.get('reason');
  if (!status) return false;
  history.replaceState(null, '', location.pathname);
  $('setup').open = true;
  const messages = {
    denied: 'Yahoo sign-in was cancelled.',
    bad_state: 'That sign-in link had expired. Try Connect Yahoo again.',
    failed: 'Yahoo sign-in failed. Try again in a moment.',
    not_configured: 'Yahoo sign-in isn’t set up on this server yet.',
    refused: `Yahoo refused the sign-in${reason ? ` (${reason.replace(/_/g, ' ')})` : ''}.`,
  };
  if (status === 'connected') await oneAtATime(chooseLeague)();
  else yahooMsg(messages[status] ?? 'Yahoo sign-in didn’t complete.', 'error');
  return true;
}

// ---------- boot ----------
if (!load()) logMsg(UNREADABLE_MSG, 'error');
try {
  bundled = await (await fetch('data/players.json')).json();
  // Optional: without it, rookies are simply listed unpriced, as before.
  rookieHistory = await fetch('data/rookie-history.json').then((r) => (r.ok ? r.json() : null), () => null);
} catch {
  logMsg('Could not load the bundled player data. Upload a projections CSV in League setup.', 'error');
}
$('bundled-label').textContent = `${bundled.season || 'Bundled'} per-game stats`;
$('data-note').replaceChildren(
  'Bundled data: ', el('a', { href: bundled.sourceUrl || '#' }, bundled.source || 'unavailable'),
  bundled.fetchedAt ? `, fetched ${bundled.fetchedAt}.` : '',
  bundled.rostersUpdatedAt
    ? ` Teams from ${bundled.rosterSeason} rosters, ${bundled.rostersUpdatedAt.slice(0, 10)}. Rookies are valued from their draft slot (what past rookies taken there were worth); other rostered players missing from those stats are listed without values.`
    : " Teams are where each player finished last season.");
$('show-drafted').checked = state.showDrafted;
if (state.draft.picks.length) $('setup').open = false;
loadYahooPicks();
if (pendingYahooPicks) {
  $('setup').open = true;
  const n = pendingYahooPicks.picks.length;
  yahooMsg(`You were drafting with a Yahoo league. Yahoo’s data isn’t saved between visits, so connect again: ${n ? `your ${n} logged pick${n > 1 ? 's' : ''}` : 'the settings you typed'} come back when you pick that league.`);
}
fillSetup();
render();
const returning = await handleYahooReturn();
// Never interrupt a draft already under way, or a Yahoo sign-in.
if (!state.draft.picks.length && !returning && !pendingYahooPicks) welcome();
