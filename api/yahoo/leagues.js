// The signed-in user's NBA leagues for the current season.
import { api, withYahoo } from '../../server/yahoo.js';
import { parseLeagues } from '../../server/yahoo-parse.js';

export const GET = withYahoo(async ({ tokens }) => ({
  leagues: parseLeagues(await api(tokens, 'users;use_login=1/games;game_codes=nba/leagues')),
}));
