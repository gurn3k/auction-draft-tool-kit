# 0014: Yahoo league import, shipped within the API agreement

Status: built 2026-12-09. Goes live once Yahoo switches on the new app's access. Ships the import half of [0005](0005-yahoo-sign-in.md); live draft sync stays parked.

## Context

Yahoo approved Cap Drafter for its Fantasy Sports API. The API Access and Use Agreement (effective 2026-11-23, countersigned 2026-12-08) sets the limits this release is built to:

| Agreement term | What it means here |
|---|---|
| **Approved use:** read-only access to "league budgets, roster settings, and scoring categories" to calculate auction values | Import those settings. Draft results aren't on the list, so **live sync doesn't ship** until Yahoo approves that data in writing. |
| **§2.c.vii:** don't "store, cache or index the Yahoo Fantasy Information" | Nothing from Yahoo is saved: not on a server, not in localStorage. API responses are `Cache-Control: no-store`. |
| **Attribution:** "Fantasy data provided by Yahoo Fantasy", in the footer, linked to an official Yahoo Fantasy page | Shown in the footer whenever a Yahoo league is on screen, linking to sports.yahoo.com/fantasy. |
| **§2.c.v:** handle rate limits with retries, exponential backoff and error handling | A 429 or 503 is retried up to 3 times with capped, jittered backoff that honours Retry-After, then the user is told to try again. |
| **§2.c.xii, §3.e:** no profiling, advertising, resale or AI training | Yahoo data is used only to price the board. There's no AI feature touching it. |
| **§3.d:** security to industry standard | Tokens are sealed in an AES-256-GCM, HttpOnly, Secure cookie; the client secret is only in Vercel's environment. OAuth `state` checked. League keys validated before use. |

## Decision

- **Server:** the auth and league routes from 0005 (`/api/auth/*`, `/api/yahoo/session`, `/leagues`, `/league`). The draft-results route isn't included, and a test checks it stays out.
- **Import:** as in 0005: team count, budget, roster spots without IL/IL+/NA, and the 9 valued categories, with warnings for anything else.
- **Saving, the one real change from 0005.** The app saves its state in localStorage. While a Yahoo league is on screen:
  - the **user's own setup from before the import** is what's saved, not Yahoo's;
  - the **picks the user logs** are saved separately (player, price, team number), because they're the user's own entries and losing them to a refresh mid-draft would be worse than the import's convenience is good;
  - after a refresh, Yahoo's settings are gone. The page says so, and connecting the same league again offers the saved picks back.
  - **Disconnect** puts the user's own setup back and clears the Yahoo-league picks.

## Trade-off

A refresh during a draft costs one click (Connect Yahoo) to get the league back. That's the price of not storing Yahoo data, and it's small next to the agreement.

## Verification

- Unit and handler tests (`test/yahoo.test.js`): parsing, sealing, state check, refresh, 403 and 429 handling, backoff, `no-store`, key validation, no draft route.
- Browser test with Yahoo stubbed at the network: import, credit line shown, nothing from Yahoo in localStorage, refresh then restore, disconnect.
- **Not yet checked live.** The parsers follow Yahoo's documented JSON. The first real sign-in after Yahoo switches access on is the check, especially the budget field name.

## Next

Ask Yahoo, in writing, to add draft results to the approved use, and to approve the Chrome side panel ([0009](0009-chrome-extension-and-yahoo-terms.md)). Live sync from 0005 then comes back with the same no-storage rules.
