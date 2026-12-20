<div align="center">
    <img src="assets/banner.png" height="140" alt="beli mcp" />
    <br/>
    <h1>beli-mcp</h1>
    Your Beli rankings, friends and lists, inside Claude.
    <br/><br/>
    <a href="#about">About</a>
    &nbsp;&bull;&nbsp;
    <a href="#tools">Tools</a>
    &nbsp;&bull;&nbsp;
    <a href="#setup">Setup</a>
    &nbsp;&bull;&nbsp;
    <a href="#how-it-works">How It Works</a>
    &nbsp;&bull;&nbsp;
    <a href="#research">Research</a>
    &nbsp;&bull;&nbsp;
    <a href="#safety">Safety</a>
    &nbsp;&bull;&nbsp;
    <a href="#tech-stack">Tech Stack</a>
</div>

> **Unofficial.** Not affiliated with or endorsed by Beli. Beli has no public
> API; this server uses the private one its app uses, so Beli can break it at any
> time, and using it probably breaks Beli's Terms of Service. Keep it to your own
> account.

## About

beli-mcp is an [MCP](https://modelcontextprotocol.io) server for **Beli**, the
restaurant-ranking app. It gives Claude (or any MCP client) your Been list and
scores, your Want to Try list, the people you follow and their lists, Beli's
curated Top-N lists, and what's popular around you, and lets it act on your
account when you allow it.

It is not just a wrapper around endpoints. The interesting questions are social
ones ("where should we eat tonight?"), so most of the value is in tools that read
several people's lists and combine them: friends' top picks you haven't tried, a
shared wishlist for a group, taste overlap with a friend.

```text
"Where should I eat in Boston that my friends love and I haven't been to?"
"I'm getting dinner with alice and sam in Brooklyn. Where should we go?"
"Show me Beli's top ramen list. Which of those have I been to?"
"What should I order at Matsunori?"
"Is this place a crowd favourite or divisive?"
"Rank Saltie Girl as liked, with a note: get the lobster roll."
```

## Tools

**46 tools**: 36 that read, 10 that write. Writes are off until you turn them on.
Every one has been run against a live Beli account.

### You and your lists

| Tool | Does |
| :--- | :--- |
| `whoami` | Your account, plus how many places you've ranked and bookmarked |
| `get_rankings` | A Been list with 0-10 scores, yours or a friend's. Filter by city, area, cuisine, min score; sort by score or recent visit |
| `get_want_to_try` | A Want to Try list, yours or a friend's, with the same filters |
| `get_taste_stats` | Average score by city, country and cuisine |
| `get_profile_stats` | Ranked all time and this year, Want to Try size, streak, averages |
| `list_my_photos` | Your photos at a place, or a friend's |

### Friends and recommendations

| Tool | Does |
| :--- | :--- |
| `friends_top_picks` | Places your friends score 8+ that you haven't been to, ranked by how many friends love them |
| `plan_group_meal` | For you plus named friends: a shared wishlist, then "safe bets" someone loves that the others haven't tried |
| `compare_taste` | You vs a friend: Beli's taste match, score correlation, biggest disagreements, each other's untried favourites |
| `mutual_want_to_try` | Places you and a friend both want to try |
| `shared_meals` | Meals you've logged together |
| `find_people` / `get_following` / `get_followers` | People |
| `people_you_may_know` | Who Beli suggests you follow, minus people you already do |
| `leaderboard` | The all-members leaderboard, naming people you follow and showing your position |

### Places

| Tool | Does |
| :--- | :--- |
| `search_places` | Find places by name; returns Beli `business_id` and Google `place_id` |
| `place_info` | One place from your point of view: your score or bookmark, Beli's predicted score for you, which friends have been |
| `dish_recommendations` | What to order: the dishes members recommend most |
| `place_score_distribution` | How many members ranked it, a 0-10 histogram, and the share scoring 8+ |

### Discovery and lists

| Tool | Does |
| :--- | :--- |
| `popular_in_city` | What's popular in a city now, marked with where you've been or bookmarked |
| `get_trending` | What's trending for you |
| `get_feed` | Your newsfeed |
| `browse_lists` / `read_list` | Beli's 1,200+ published lists ("Top 12 Ramen in the U.S."), searchable, and each in rank order |
| `get_guides` / `read_guide` | Guides people have made, and one in full with the author's scores and notes |
| `list_cities` / `list_cuisines` | Beli's cities (~28,000) and cuisine labels (~350) |
| `get_notifications` | Your notifications, linked to any list they mention |
| `get_referral_link` | Your invite link |

### Reservations

| Tool | Does |
| :--- | :--- |
| `check_availability` | Open tables at one place on a date for your party, via OpenTable, Resy, SevenRooms or Tock: each time, its seating, a booking link, and the card and cancellation terms |
| `find_tables` | Which of up to 30 places have a table near a time. Pass ids, or check your whole Want to Try list |
| `my_reservations` | Tables you booked through Beli, shared tables you claimed or posted, and your sharing priority and credits |
| `shared_reservations` | Beli's marketplace: tables members shared that you can claim now, and what got claimed today |
| `list_table_alerts` | Your table-release alerts: place, date, when Beli will ping you, and the release rule |
| `set_table_alert` *(write)* | A Beli push notification just before a hard-to-book place releases tables for your date |

**Table alerts** are the big one. Beli knows when hard-to-book places release
tables (Don Angie: 6 days ahead at 9:00 AM ET on Resy). Ask for "an alert for
Don Angie on Jan 2" and Beli pings your phone at 8:55 AM on Dec 27, five minutes
before the drop. It works for places whose release schedule Beli tracks, and the
tool says so plainly when it doesn't. Cancel alerts in the Beli app.

Booking stays with you. Every table we've seen needs a credit card or deposit, so
the tools hand you the restaurant's booking link (or you book in the Beli app)
instead of placing the booking themselves.

### Writes (opt-in)

| Tool | Does |
| :--- | :--- |
| `add_want_to_try` / `remove_want_to_try` | Bookmark or un-bookmark a place |
| `rank_place` / `delete_ranking` | Rank a place as liked, fine or disliked (Beli computes the score), with a visit date and note; or remove a ranking. Ranking posts to your feed |
| `set_place_notes` | Write or clear your note on a place |
| `follow_user` / `unfollow_user` | Follow or unfollow. Following notifies them |
| `upload_photo` / `delete_photo` | Upload a photo of a place from a local file, or delete one. Photos show on the place's page |

Friends can be named by username (`alice_eats`, `@alice_eats`), display name
(`Alice`) or user id; people you follow are searched first. Places take a
`business_id` or a name plus city. Two prompts ship too: `where_to_eat` and
`taste_report`.

## Setup

Needs **Node.js 20+**.

```bash
git clone https://github.com/pk-code-pk/beli-mcp && cd beli-mcp
npm install && npm run build
```

### Log in once

```bash
npm run login
```

Enter your Beli email (or phone as `+15551234567`) and password. The session
tokens go to `~/.beli-mcp/session.json`, readable only by you.

Beli's session lasts 7 days and can't be extended by refreshing. So login asks
one question: **remember your password in the system keychain?** Say yes and
beli-mcp logs itself back in when the week runs out, so you never log in again.
The password goes to the macOS Keychain (or GNOME Keyring / KWallet on Linux),
never to a file. Say no and nothing is stored; run `npm run login` again
after 7 days.

| Command | What it does |
| :--- | :--- |
| `node dist/cli.js whoami` | Shows the account, when the session ends, and whether it renews itself |
| `node dist/cli.js refresh` | Renews the session now with the remembered password |
| `node dist/cli.js logout` | Deletes the session **and** the remembered password |

Automatic re-login happens at most once an hour, so a changed password or a Beli
outage can never turn into a stream of login attempts.

If your Beli account only ever signed in with a text code, set a password in the
app first.

### Add it to your client

**Claude Code**

```bash
claude mcp add beli -- node "$(pwd)/dist/cli.js"
```

Add `-e BELI_ALLOW_WRITES=1` before `--` to turn on the write tools.

**Claude Desktop**: Settings → Developer → Edit Config:

```json
{
  "mcpServers": {
    "beli": {
      "command": "node",
      "args": ["/absolute/path/to/beli-mcp/dist/cli.js"],
      "env": { "BELI_ALLOW_WRITES": "1" }
    }
  }
}
```

Leave out `env` to stay read-only. Restart the client and ask it something.

### Settings

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `BELI_ALLOW_WRITES` | off | `1` turns on the 10 write tools |
| `BELI_MIN_INTERVAL_MS` | `1000` | Minimum gap between requests. Beli throttles bursts |
| `BELI_CACHE_TTL_MS` | `300000` | How long reads are cached (5 min) |
| `BELI_REQUEST_TIMEOUT_MS` | `20000` | Give up on a single Beli request after this long |
| `BELI_SESSION_FILE` | `~/.beli-mcp/session.json` | Where tokens live |
| `BELI_EMAIL` / `BELI_PHONE` + `BELI_PASSWORD` | unset | Non-interactive login when the session expires |
| `BELI_REMEMBER` | ask | `1` or `0` answers the keychain question without a prompt |
| `BELI_NO_KEYCHAIN` | off | `1` never touches the system keychain |
| `BELI_USER_AGENT` | an iPhone UA | Browser User-Agent sent to Beli |

## How It Works

### Client

A small TypeScript client ([`src/client.ts`](src/client.ts)) over Beli's private
API, which runs on two Google Cloud Run services: one for login, one for
everything else.

*   **Sessions**: login trades credentials for a 20-minute access token and a
    7-day refresh token. Access is refreshed a minute before it expires, through
    a single-flight wrapper so parallel tool calls share one refresh.
*   **Pacing**: requests go out one at a time, at least a second apart, from one
    queue shared by every tool. Reads are cached for five minutes and the cache is
    cleared after any write.
*   **Retries**: `429` and `503` back off (honouring `Retry-After`, capped at
    15 s). A stray `405` on a read is retried once, but only if it came back
    fast: when Beli is struggling it stalls ~10 s and then answers `405`, and
    retrying those only multiplies the wait. Every request gives up after 20 s.

### Tools

[`src/tools.ts`](src/tools.ts) turns raw responses into what a model can use:
businesses collapsed to name, area, cuisines and price; UI-only fields dropped;
long arrays capped. Social tools (`friends_top_picks`, `plan_group_meal`,
`compare_taste`) read each person's list and do the aggregation locally
([`src/social.ts`](src/social.ts)), including a Pearson correlation of scores on
shared places.

## Research

Beli publishes nothing about its API. What the server needs came from three
earlier reverse-engineering projects (credited below) and from probing the live
service, and most of the problems were silent ones.

### The login 403

Every existing Beli client stopped being able to log in. Beli answered
`403 {"detail":"You do not have permission to perform this action."}` to the
token endpoint, which reads like an account or attestation problem. It was the
`Origin` header. Sending the same request with fake credentials and only the
origin changed:

| `Origin` | Result |
| :--- | :--- |
| `https://localhost` (what clients sent) | 403 |
| `http://localhost` (the published fix) | 403 |
| `capacitor://localhost` | 401: wrong password, so past the gate |

The app is a Capacitor webview, and Beli now accepts only that scheme. The login
server does advertise app-attestation headers (`x-attest-assertion`,
`x-beli-device-sig`) in its CORS allow-list, but does not require them today; a
client that never signs is fine as long as the origin matches. If Beli starts
enforcing attestation, logins will fail and this server will not try to fake it.

### Two kinds of list id

Beli's published Top-N lists and users' guides both look like "a list with an
integer id", and both ids fit the guide reader. Passing published list `4527`
("Top 12 Ramen in the U.S.") to it returns guide `4527`, an unrelated Toronto
city guide, with no error. Published lists have their own item endpoint, so they
get their own tool (`read_list` vs `read_guide`), and the descriptions tell the
model which id goes where.

### Rankings are a seed, not a score

The app never sends a score. Ranking a place sends a sentiment seed (liked 2.5,
fine 1.5, disliked 0.5) and Beli places it among your existing rankings and
returns the 0-10 score itself. `rank_place` therefore asks for liked, fine or
disliked and reports the score Beli computed, rather than offering a score field
that would be ignored.

## Safety

*   **Read-only by default.** Write tools are not even listed until
    `BELI_ALLOW_WRITES=1`, and every one carries MCP's `readOnlyHint: false`;
    deletes and unfollows add `destructiveHint`.
*   **No double posts.** `rank_place` refuses a place you've already ranked;
    `follow_user` and `unfollow_user` check the existing follow first.
*   **No login loops.** The server reuses its saved session. It logs in by itself
    only if you chose to remember your password, and then at most once an hour,
    so a changed password or an outage can't become a stream of logins. Another
    project's account was deactivated after scripts logged in repeatedly and
    burst requests; pacing every request through one queue exists to avoid that
    traffic shape.
*   **Your password stays yours.** It's sent only to Beli. It's stored only if you
    opt in, and then only in your OS keychain, never in a file or on a command line.

## Tests

```bash
npm test
```

26 end-to-end tests run the real CLI and MCP server over stdio against a fake Beli
backend ([`test/fake-beli.mjs`](test/fake-beli.mjs)) built from live response
shapes, covering every tool: login and refresh, private profiles, `429`/`405`
retries, the published-list vs guide split, multipart photo uploads, and the
exact payloads each write sends. Nothing in the tests talks to the real Beli.

## Tech Stack

### Core
*   **TypeScript 5** on **Node.js 20+**, native `fetch` and `FormData`.

### Libraries
*   **@modelcontextprotocol/sdk**: MCP server over stdio.
*   **zod**: tool input schemas.

### Testing
*   **node:test**, with an in-process fake Beli server.

## Credits

Endpoints and payloads build on these MIT-licensed projects:

*   [ProjectBarks/beli-api](https://github.com/ProjectBarks/beli-api): OpenAPI spec and HAR-based endpoint catalogue
*   [jcjc-dev/beli-mcp](https://github.com/jcjc-dev/beli-mcp): the first Beli MCP; ranking and photo payloads
*   [horse-3903/beli-api-spec](https://github.com/horse-3903/beli-api-spec): live-verified response shapes and guide parameters

Not affiliated with or endorsed by Beli. MIT licensed.
