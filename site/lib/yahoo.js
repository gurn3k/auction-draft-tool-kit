// Turns an imported Yahoo league into app settings. Pure, so it is tested with
// the engine. Nothing it returns is saved: Yahoo's data stays in memory (ADR 0014).
import { CATEGORIES, YAHOO_DEFAULTS } from './valuation.js';
import { leagueProblem } from './draft.js';

// Yahoo league (from /api/yahoo/league) → app league + team names + warnings.
export function leagueFromYahoo(y, current = YAHOO_DEFAULTS) {
  const warnings = [];
  const known = new Set(CATEGORIES.map((c) => c.key));
  const categories = y.categories.filter((k) => known.has(k));

  if (y.scoring === 'point' || y.scoring === 'headpoint') {
    warnings.push('This is a points league. Values here are for category leagues, so treat them as a rough guide.');
  }
  if (!y.isAuction) warnings.push('Yahoo lists this league’s draft as a snake draft, not salary cap. Values still work as a ranking.');
  if (y.unsupported.length) {
    warnings.push(`Not valued (no data for them): ${y.unsupported.join(', ')}. Values use the league’s other ${categories.length} categories.`);
  }
  if (!categories.length) warnings.push('None of this league’s categories can be valued, so the 9 standard ones are used.');
  if (!y.budget) warnings.push('Yahoo didn’t report the salary cap budget. Check “Budget per team” matches your commissioner’s setting.');

  const teams = y.teams.length || y.numTeams;
  const mine = y.teams.findIndex((t) => t.mine);
  const myTeam = Math.max(0, mine);
  const league = {
    teams,
    budget: y.budget || current.budget || YAHOO_DEFAULTS.budget,
    rosterSize: y.rosterSize || current.rosterSize,
    minGames: current.minGames ?? YAHOO_DEFAULTS.minGames,
    categories: categories.length ? categories : CATEGORIES.map((c) => c.key),
  };
  return {
    league,
    // A league the app can't price (say 30 teams, or a budget under $1 a spot)
    // is refused with the reason, rather than imported and left to break the board.
    problem: leagueProblem(league),
    // One name per seat, even when Yahoo lists no teams or leaves a name out.
    teamNames: Array.from({ length: Number.isInteger(teams) && teams > 0 ? teams : 0 }, (_, i) => y.teams[i]?.name || `Team ${i + 1}`),
    ownsTeam: mine >= 0,
    teamIndex: Object.fromEntries(y.teams.map((t, i) => [t.key, i])),
    myTeam,
    warnings,
  };
}

// The settings a user typed by hand while a Yahoo league is connected (say, a
// budget Yahoo didn't report). Only these numbers are ever saved, and only when
// they differ from the import, so nothing Yahoo reported is stored (ADR 0014).
// Categories are left out: the list is mostly Yahoo's, and order alone differs.
// Teams are left out: changing them starts a new draft anyway.
const EDITABLE = ['budget', 'rosterSize', 'minGames'];
export function userEdits(league, imported) {
  const out = {};
  for (const k of EDITABLE) {
    const v = league?.[k];
    if (Number.isInteger(v) && v >= 0 && v !== imported?.[k]) out[k] = v;
  }
  return out;
}

