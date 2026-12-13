# Cap Drafter
[![Tests](https://github.com/gurn3k/auction-draft-tool-kit/actions/workflows/tests.yml/badge.svg)](https://github.com/gurn3k/auction-draft-tool-kit/actions/workflows/tests.yml)

Live auction prices for Yahoo fantasy basketball salary cap drafts.

**Try it:** https://fan-basketball-drafter.vercel.app. It needs no sign-up, and your draft stays in your browser. The site counts page views with Vercel Web Analytics, which sets no cookies and doesn't see your draft.

**Connect Yahoo** (optional) imports your league's budget, roster spots and scoring categories through Yahoo's Fantasy API, which Yahoo has approved Cap Drafter to use. Nothing from Yahoo is saved ([ADR 0014](docs/adr/0014-yahoo-import-under-the-agreement.md)). Hosting it needs four Vercel environment variables: `YAHOO_CLIENT_ID`, `YAHOO_CLIENT_SECRET`, `YAHOO_REDIRECT_URI` and `SESSION_SECRET` (see [ADR 0005](docs/adr/0005-yahoo-sign-in.md#configuration-vercel-environment-variables)).

Found a bug or have an idea? [Send feedback](https://github.com/gurn3k/auction-draft-tool-kit/issues/new?template=feedback.yml).

Not affiliated with Yahoo.

![Cap Drafter during a live draft: Stephen Curry on the block with a $33 Bid to, after nine picks have pushed league inflation to −1.6%](docs/screenshot.png)

## The problem

In a salary cap draft, every manager gets a budget (Yahoo's default is $200) and bids on players one at a time. Yahoo's draft room shows a fixed "projected salary" next to each player. That number ignores your league's budget, roster size and categories. It also ignores the room: once a few stars sell for more or less than expected, every remaining price should move. Nobody can redo that maths by hand under a 30-second bid clock.

Cap Drafter prices every player for your league and re-prices the board after every sale. It sits in a second window beside the draft room.

## What it does

- **Prices for your league.** Connect Yahoo to import your league, or set the budget, teams, roster spots and categories by hand. Each player gets a whole-dollar value, and together the values spend exactly the league's money.
- **Live re-pricing.** Log a sale (player, price, team) and the money and spots left are shared out again over the players still available. The board shows the room's inflation as it happens.
- **Bid to.** The most I should pay: the live price, adjusted toward the categories my roster is short in, and capped at what I can actually bid.
- **Room awareness.** Every team's money left, open spots and max bid, so you can see who can still afford a player.
- **A 30-second start.** A short welcome, then an optional 6-step tour that rings the real controls one at a time: League setup, Connect Yahoo, search, Bid to, Log pick and a price on the board.
- **Your own prices.** Type your own value for any player and the rest re-price around it, or upload a CSV to replace the bundled 2025-26 stats.

## How I approached it

I recorded each decision as an ADR while I built, including the ones that reversed earlier calls.

| Decision | Why it's interesting |
|---|---|
| [0001 Web app first](docs/adr/0001-web-app-first.md) | The ideal home is a browser extension inside Yahoo's draft room. I shipped the smallest thing that could be used in a real draft, and kept the engine free of DOM code so an extension can reuse it unchanged. |
| [0002 Valuation method](docs/adr/0002-valuation-method.md) | z-scores against the players who actually get drafted, not the whole league. Shooting percentages are scored by volume-weighted impact, and money is split by value over replacement. The known simplifications are listed rather than hidden. |
| [0006 Worth to you](docs/adr/0006-worth-to-you.md) | League prices ignore your roster. This tilts the price by up to ±20% toward the categories you're losing. The tilt builds up as you fill the first half of your roster. |
| [0005 Yahoo sync](docs/adr/0005-yahoo-sign-in.md) | I built sign-in, league import and live draft sync. Then Yahoo started requiring approval for its Fantasy API, so I applied rather than ship a button that couldn't work. Yahoo approved reading league settings, so league import shipped under that agreement (0014). Live draft sync needs a further approval. |
| [0014 Yahoo import, within the agreement](docs/adr/0014-yahoo-import-under-the-agreement.md) | Yahoo approved API access for league settings. I shipped the import and held back live sync, because draft results aren't in the approved use. The agreement bars storing Yahoo data, so the app saves the user's own setup and picks, never Yahoo's. |
| [0007 Licensed data](docs/adr/0007-licensed-player-data.md) | Before launch I checked the stats source's terms. They ruled out tools built on scraped data, so I compared five alternatives, switched to a licensed API, and checked the new data matched the old exactly. |
| [0009 Extension and Yahoo's terms](docs/adr/0009-chrome-extension-and-yahoo-terms.md) | A Chrome extension that reads Yahoo's draft room could skip the API approval, but Yahoo's terms ban automated data collection without permission, so it swaps an approval for a terms risk. I chose a read-only side panel that never touches Yahoo's pages, kept waiting on the API, and emailed Yahoo about the extension's use. |
| [0010 Notes, not hand-set prices](docs/adr/0010-player-notes.md) | I set one player's price by hand after a season that looked like an anomaly, then reversed it: prices stay computed from data for everyone, and a note on his card flags the anomaly instead. |
| [0011 My values](docs/adr/0011-my-values.md) | Users can type their own price for any player instead of uploading a whole CSV. Everyone else is re-priced around it, so totals still add up to the league's money. |
| [0012 Rookie values](docs/adr/0012-rookie-values.md) | Rookies have no NBA stats. They're priced from what past rookies taken in the same draft slot were worth, busts included, by the same method as everyone else. Users can still set their own. |
| [0013 Missed games](docs/adr/0013-missed-games.md) | Per-game averages ignore availability. Players who were regulars but played under 60 games in 2 of the last 3 seasons lose 10% of their value above replacement. The data doesn't say why games were missed, so the rule uses minutes to tell injuries from bench roles. |

[PRD.md](PRD.md) has the scope, success criteria and what's deliberately out.

## How I know the numbers are right

- **The maths is tested.** 152 tests run with `npm test`. They check that whole-dollar values add up to exactly teams × budget, and that live prices share out exactly the money left, across 350 random leagues with My values, rookies and random legal picks. They also check that illegal picks and unclear typed amounts are refused, that CSV import and name matching work, and that Yahoo data is parsed safely and never saved. 43 of them drive the page in headless Chromium when Playwright is installed (or an installed Chrome, with `CHROME_PATH`), including the welcome, the tour at desktop and phone widths, and Connect Yahoo against a stubbed Yahoo API. They're skipped when Playwright isn't installed, as in CI.
- **The data is cross-checked.** Moving to licensed data changed no one's value (checked on 2026-10-19). Today, with Yahoo defaults, rookie values and the missed-games discount: Nikola Jokić $75, Victor Wembanyama $70, Shai Gilgeous-Alexander $64, and 156 players priced at exactly $2,400. A test keeps these figures in line with the code.
- **It has been used in a live draft run.** I ran it beside a Yahoo draft room on 2026-10-18.
- **Connect Yahoo works on a real league.** On 2026-12-12, on the live site, it imported my own 12-team league: teams, roster spots and all 9 categories.
- **I tried to break it.** A review on 2026-11-13 found 18 problems, the worst a Value column that added up to $2,402 in a $2,400 league. All 18 are fixed, each with a test. Every finding, and what's still open: [docs/FINDINGS.md](docs/FINDINGS.md).

## What's next

- Live draft sync and a Chrome side panel beside Yahoo's draft room, each once Yahoo approves it, so the product stays within its agreement at each step.
- Positional scarcity, once real Yahoo position eligibility is available.
- Punt builds. The engine already takes any category list.

## Run it locally

```sh
npm run serve     # http://localhost:8080
npm test
npm run fetch     # rebuild player data (needs a balldontlie key; see ADR 0007)
```

Requires Node 22.9+. The app is static, with no build step and no dependencies.

## Layout

```
site/            static app (deploys as-is)
  lib/           pure engine, no DOM: valuation, draft, fit, csv, match, names
  app.js         UI
  tour.js        the on-screen tour
  data/          players.json (bundled data), rookie-history.json, projections-template.csv
  privacy.html   privacy page
scripts/         fetch-stats.js + bdl.js (data build), serve.js (local preview)
test/            node --test
data/            display-names.json, player-notes.json (hand-kept)
docs/adr/        decision records
```

Player data: [balldontlie](https://www.balldontlie.io/), 2025-26 regular season and 2026-27 rosters, as of 2026-10-19.

© 2026 Gurnek Khaira. The code is under the [MIT License](LICENSE). The player data comes from balldontlie, stays under [its terms](https://www.balldontlie.io/), and is not covered by that license. Built by [gurn3k](https://www.gurn3k.com).
