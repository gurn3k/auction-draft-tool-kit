// One league's settings and teams: ?key=466.l.12345
import { LEAGUE_KEY, api, badRequest, withYahoo } from '../../server/yahoo.js';
import { parseLeague } from '../../server/yahoo-parse.js';

export const GET = withYahoo(async ({ tokens, url }) => {
  const key = url.searchParams.get('key') ?? '';
  if (!LEAGUE_KEY.test(key)) throw badRequest('Invalid league key.');
  return { league: parseLeague(await api(tokens, `league/${key};out=settings,teams`)) };
});
