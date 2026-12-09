// Turns Yahoo Fantasy API JSON (format=json) into the app's shapes. Pure, so it
// is tested on fixtures. Yahoo's JSON mirrors its XML: collections are objects
// keyed "0", "1", … plus "count", and an entity is an array of fragments
// ([{league_key}, {name}, …] or [[…props], {subresource}]) to be merged.

// Merge an entity's fragments into one object.
export function obj(x) {
  if (Array.isArray(x)) return x.reduce((acc, part) => Object.assign(acc, obj(part)), {});
  return x && typeof x === 'object' ? x : {};
}

// A collection ({"0": {league: …}, count} or [{stat: …}, …]) → the list of items.
export function list(coll, key) {
  if (!coll) return [];
  if (Array.isArray(coll)) return coll.map((c) => c?.[key]).filter((v) => v !== undefined);
  return Object.keys(coll).filter((k) => /^\d+$/.test(k)).sort((a, b) => a - b)
    .map((k) => coll[k]?.[key]).filter((v) => v !== undefined);
}

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

// GET users;use_login=1/games;game_codes=nba/leagues
// Only the most recent NBA season's leagues are returned.
export function parseLeagues(json) {
  const user = obj(list(json?.fantasy_content?.users, 'user')[0]);
  const games = list(user.games, 'game').map(obj).filter((g) => g.code === 'nba');
  if (!games.length) return [];
  const season = Math.max(...games.map((g) => Number(g.season)));
  return games
    .filter((g) => Number(g.season) === season)
    .flatMap((g) => list(g.leagues, 'league').map(obj))
    .map((l) => ({
      key: l.league_key,
      name: l.name,
      teams: num(l.num_teams),
      season: String(l.season ?? season),
      draftStatus: l.draft_status ?? null, // predraft | draft | postdraft
      scoring: l.scoring_type ?? null, // head | headpoint | point | roto …
      url: l.url ?? null,
    }));
}

// Yahoo NBA stat ids for the 9 categories the app can value.
const STAT_IDS = { 5: 'fg', 8: 'ft', 10: 'tpm', 12: 'pts', 15: 'reb', 16: 'ast', 17: 'stl', 18: 'blk', 19: 'tov' };
const STAT_NAMES = { 'FG%': 'fg', 'FT%': 'ft', '3PTM': 'tpm', PTS: 'pts', REB: 'reb', AST: 'ast', ST: 'stl', STL: 'stl', BLK: 'blk', TO: 'tov' };
// Roster slots that aren't bought at auction.
const NOT_BOUGHT = new Set(['IL', 'IL+', 'NA']);
// Yahoo hasn't documented the auction budget's field name; these are checked in order.
const BUDGET_KEYS = ['salary_cap', 'auction_budget', 'draft_budget', 'budget'];

// GET league/{key};out=settings,teams
export function parseLeague(json) {
  const league = obj(json?.fantasy_content?.league);
  const settings = obj(league.settings);

  const positions = list(settings.roster_positions, 'roster_position').map((p) => ({
    position: p.position, count: num(p.count) ?? 0,
  }));
  const rosterSize = positions.filter((p) => !NOT_BOUGHT.has(p.position)).reduce((a, p) => a + p.count, 0);

  const stats = list(settings.stat_categories?.stats, 'stat')
    .filter((s) => String(s.enabled ?? '1') === '1' && String(s.is_only_display_stat ?? '0') !== '1');
  const categories = [];
  const unsupported = [];
  for (const s of stats) {
    const k = STAT_IDS[s.stat_id] ?? STAT_NAMES[s.display_name] ?? STAT_NAMES[s.abbr];
    if (k) categories.push(k);
    else unsupported.push(s.display_name ?? s.name ?? `stat ${s.stat_id}`);
  }

  const budgetKey = BUDGET_KEYS.find((k) => num(settings[k]) > 0);
  const teams = list(league.teams, 'team').map(obj)
    .map((t) => ({
      key: t.team_key,
      id: num(t.team_id),
      name: t.name,
      mine: String(t.is_owned_by_current_login ?? '0') === '1',
    }))
    .sort((a, b) => a.id - b.id);

  return {
    key: league.league_key,
    name: league.name,
    season: league.season ? String(league.season) : null,
    draftStatus: league.draft_status ?? null,
    scoring: league.scoring_type ?? null,
    numTeams: num(league.num_teams) ?? teams.length,
    isAuction: String(settings.is_auction_draft ?? '0') === '1',
    draftType: settings.draft_type ?? null,
    budget: budgetKey ? num(settings[budgetKey]) : null,
    rosterSize,
    positions,
    categories,
    unsupported,
    teams,
  };
}
