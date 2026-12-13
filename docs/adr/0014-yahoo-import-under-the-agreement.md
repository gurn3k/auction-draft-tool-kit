# 0014: Yahoo league import, shipped within the API agreement

Status: built 2026-12-09. Goes live once Yahoo switches on the new app's access. Ships the import half of [0005](0005-yahoo-sign-in.md); live draft sync stays parked.

## Context

Yahoo approved Cap Drafter for its Fantasy Sports API. The API Access and Use Agreement (effective 2026-11-23, countersigned 2026-12-08) sets the limits this release is built to:

| Agreement term | What it means here |
|---|---|
| **Approved use:** read-only access to "league budgets, roster settings, and scoring categories" to calculate auction values | Import those settings. Draft results aren't on the list, so **live sync doesn't ship** until Yahoo approves that data in writing. |
| **§2.c.vii:** don't "store, cache or index the Yahoo Fantasy Information" | Nothing from Yahoo is saved: not on a server, not in localStorage. API responses are `Cache-Control: no-store`. |
| **Attribution:** "Fantasy data provided by Yahoo Fantasy", in the footer, linked to an official Yahoo Fantasy page | Shown in the footer whenever Yahoo data is on screen: an imported league, the league picker, or a message naming a league. Links to sports.yahoo.com/fantasy. |
| **§2.c.v:** handle rate limits with retries, exponential backoff and error handling | A 429, 503 or 999 (Yahoo's own throttling code) is retried up to 2 times with capped, jittered backoff. A Retry-After longer than 2 seconds stops the retries and the user is told how long Yahoo asked to wait. |
| **§2.c.xii, §3.e:** no profiling, advertising, resale or AI training | Yahoo data is used only to price the board. There's no AI feature touching it. |
| **§3.d:** security to industry standard | Tokens are sealed in an AES-256-GCM, HttpOnly, Secure cookie; the client secret is only in Vercel's environment. OAuth `state` checked. League keys validated before use. |

## Decision

- **Server:** the auth and league routes from 0005 (`/api/auth/*`, `/api/yahoo/session`, `/leagues`, `/league`). The draft-results route isn't included, and a test checks it stays out.
- **Import:** as in 0005: team count, budget, roster spots without IL/IL+/NA, and the 9 valued categories, with warnings for anything else.
- **Saving, the one real change from 0005.** The app saves its state in localStorage. While a Yahoo league is on screen:
  - the **user's own setup and draft** stay exactly as saved, and only their other preferences are updated, so a second tab running the user's own draft is never overwritten. A connected tab also takes the user's values and projections file from other tabs, so it never saves a stale copy back;
  - the **picks the user logs** are saved separately (player, price, team number), with **the numbers they typed by hand** since the import: budget, roster spots or minimum games (say, a budget Yahoo didn't report), and only where they differ from Yahoo's. Category changes aren't saved, because the list is mostly Yahoo's. These are the user's own entries, and losing them to a refresh mid-draft would be worse than the import's convenience is good;
  - after a refresh, Yahoo's settings are gone. The page says so, and connecting the same league again offers the saved picks and edits back. Each pick is replayed through the normal checks, and any that don't fit are dropped and reported.
  - **Switching to another Yahoo league** asks before clearing the picks.
  - **Only one tab at a time holds a Yahoo league** (a Web Locks lock, released when the tab closes, disconnects, a Connect fails, or the page leaves for Yahoo's sign-in; nothing is stored). The lock is checked again just before a league is connected, one Connect or Import runs at a time, and Disconnect cancels a Connect or Import still loading, at whatever step it has reached, including a trip to Yahoo's sign-in page that hasn't left yet. Two connected tabs would each save their own pick list over the other's.
  - **Disconnect** puts the user's own setup back, as saved, and clears the Yahoo-league picks.
- **A dead sign-in is forgotten.** When Yahoo refuses the token (revoked, expired, password changed), the session cookie is cleared, so the next Connect Yahoo goes back to Yahoo's sign-in page.

## Trade-off

A refresh during a draft costs one click (Connect Yahoo) to get the league back. That's the price of not storing Yahoo data, and it's small next to the agreement.

## Verification

- Unit and handler tests (`test/yahoo.test.js`): parsing, sealing, state check, refresh, 401, 403, 429 and 999 handling, backoff and Retry-After, `no-store`, key validation, no draft-results call anywhere in the server code.
- An independent review before merge found six defects (a sign-in that couldn't be recovered, a crash on a league with no team list, picks lost on switching leagues or after a hand-set budget, one tab overwriting another, and the credit line missing from the league picker). Each has a test that failed on the old code.
- Browser tests with Yahoo stubbed at the network: import, credit line, nothing from Yahoo in localStorage, refresh then restore, disconnect, hostile names, unusable leagues, two tabs.
- **Not yet checked live.** The parsers follow Yahoo's documented JSON. The first real sign-in after Yahoo switches access on is the check, especially the budget field name.

## Next

Ask Yahoo, in writing, to add draft results to the approved use, and to approve the Chrome side panel ([0009](0009-chrome-extension-and-yahoo-terms.md)). Live sync from 0005 then comes back with the same no-storage rules.
