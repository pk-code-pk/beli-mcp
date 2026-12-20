# beli-mcp

An unofficial [MCP](https://modelcontextprotocol.io) server for **Beli**, the restaurant-ranking app. It lets Claude (or any MCP client) read your rankings, your Want to Try list, your friends' lists and your feed, and recommend places from them.

> **Unofficial.** Beli has no public API. This server uses Beli's private app API, as documented by other people's reverse-engineering work, so Beli can break it at any time. Using it probably violates Beli's Terms of Service; the realistic risk is losing your account. Keep it to your own account, keep it private, and don't hammer their servers.

## What you can ask

- "What are my top 10 Thai places?"
- "Where should I eat in the West Village that my friends love and I haven't been to?"
- "I'm getting dinner with alice and sam in Brooklyn. Where should we go?"
- "How similar is my taste to alice's? Where do we disagree most?"
- "Is Sushi Nakazawa worth it for me? Which friends have been?"
- "What's trending? What's new in my feed?"
- "What's popular in Boston right now that I haven't tried?"
- "Show me Beli's top ramen list. Which of those have I been to?"
- "What should I order at Matsunori?"
- "Is this place a crowd favourite or divisive?"
- "What are my Beli stats this year?"

## Tools

| Tool | What it does |
|---|---|
| `whoami` | Your account, plus how many places you've ranked and bookmarked |
| `get_rankings` | A ranked Been list with 0-10 scores (yours or a friend's). Filters: city, neighborhood, cuisine, min score. Sort by score or by most recent visit |
| `get_want_to_try` | A Want to Try list (yours or a friend's), with the same filters |
| `get_taste_stats` | Average score by city, country and cuisine |
| `search_places` | Find places by name; returns Beli `business_id` and Google `place_id` |
| `place_info` | One place from your point of view: your score or bookmark status, Beli's predicted score for you, which friends have been or want to go |
| `get_trending` | What's trending for you, filterable by city or cuisine |
| `get_feed` | Your newsfeed |
| `find_people` / `get_following` / `get_followers` | People |
| `compare_taste` | You vs a friend: Beli's taste match, score correlation on shared places, biggest disagreements, each person's favourites the other hasn't tried |
| `mutual_want_to_try` | Places you and a friend both want to try |
| `friends_top_picks` | Places your friends score 8+ (adjustable) that you haven't been to, ranked by how many friends love them |
| `plan_group_meal` | For you plus named friends: a shared wishlist (places several of you want to try), then "safe bets" someone in the group loves that the others haven't been to |
| `popular_in_city` | What's popular on Beli in a city right now, marked with where you've been or bookmarked |
| `list_cities` / `list_cuisines` | Beli's cities (headline list, or search all ~28,000) and its ~350 cuisine labels |
| `browse_lists` / `read_list` | Beli's 1,000+ curated published lists ("Top 12 Ramen in the U.S."), searchable, and each one in rank order |
| `get_guides` / `read_guide` | Guides people have made, and one guide in full with the author's scores, notes and favourite dishes |
| `place_score_distribution` | How many members ranked a place, a 0-10 histogram of their scores, and the share scoring 8+ |
| `dish_recommendations` | What to order: the dishes members recommend most at a place |
| `people_you_may_know` | Who Beli suggests you follow, minus people you already do |
| `leaderboard` | The all-members leaderboard by places ranked, naming people you follow and showing your position |
| `get_profile_stats` | Places ranked (all time and this year), Want to Try size, streak, and averages by city and cuisine |
| `shared_meals` | Meals you've logged together with a friend |
| `get_notifications` | Your notifications, newest first, with links to any list they mention |
| `get_referral_link` | Your personal invite link |
| `list_my_photos` | Your photos at a place (or a friend's), with photo ids |
| `add_want_to_try` / `remove_want_to_try` | Add or remove a Want to Try place. **Write** |
| `rank_place` / `delete_ranking` | Rank a place (liked, fine or disliked; Beli computes the 0-10 score), with an optional visit date and note; or remove a ranking. **Write**: ranking posts to your feed |
| `set_place_notes` | Write or clear your note on a place. **Write** |
| `follow_user` / `unfollow_user` | Follow or unfollow someone. **Write**: following notifies them |
| `upload_photo` / `delete_photo` | Upload a photo of a place from a local file, or delete one. **Write**: photos appear on the place's page |

**Write tools are off by default.** Set `BELI_ALLOW_WRITES=1` to turn them on.

Friends can be referred to by username (`alice_eats` or `@alice_eats`), by name (`Alice`), or by user id. The server looks in the people you follow first.

There are also two prompts, `where_to_eat` and `taste_report`.

## Setup

You need Node.js 20 or later.

### 1. Install and build

```bash
git clone <this repo> beli-mcp
```

```bash
cd beli-mcp && npm install && npm run build
```

### 2. Log in once

```bash
npm run login
```

Enter your Beli email (or phone number in `+15551234567` form) and your password. The password is sent only to Beli and is **never saved**. Only the session tokens are saved, to `~/.beli-mcp/session.json` (readable only by you). The session lasts about 7 days; after that, run `npm run login` again. Other commands are `node dist/cli.js whoami` and `node dist/cli.js logout`.

If your Beli account has no password (for example, you only ever signed in with a text code), you may need to set one in the app first.

### 3. Add it to your MCP client

**Claude Desktop:** in Settings → Developer → Edit Config, add this to `claude_desktop_config.json`, using the absolute path to your clone:

```json
{
  "mcpServers": {
    "beli": {
      "command": "node",
      "args": ["/absolute/path/to/beli-mcp/dist/cli.js"]
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add beli -- node /absolute/path/to/beli-mcp/dist/cli.js
```

To turn on the write tools (Want to Try, rankings, notes, follows and photos), add `"env": { "BELI_ALLOW_WRITES": "1" }` to the Claude Desktop entry, or pass `-e BELI_ALLOW_WRITES=1` to `claude mcp add`.

Restart the client and ask it something.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `BELI_ALLOW_WRITES` | off | `1` enables `add_want_to_try` and `remove_want_to_try` |
| `BELI_MIN_INTERVAL_MS` | `1000` | Minimum gap between API calls. Beli throttles bursts |
| `BELI_CACHE_TTL_MS` | `300000` | How long read results are cached (5 minutes) |
| `BELI_SESSION_FILE` | `~/.beli-mcp/session.json` | Where tokens are kept |
| `BELI_EMAIL` / `BELI_PHONE` + `BELI_PASSWORD` | unset | Optional non-interactive login, used when the saved session expires |
| `BELI_USER_AGENT` | an iPhone UA | Browser User-Agent sent to Beli (it rejects non-browser clients) |

## Being a good citizen

- Requests are sent one at a time, at least 1 second apart, with backoff on `429`. Reads are cached for 5 minutes.
- `friends_top_picks` reads one list per friend (by default up to 25 friends, so about 25 seconds). Name specific friends when you can.
- It's read-only unless you opt in to writes, and even then it can only touch your own Want to Try list. Nothing ranks places, follows people or posts.

## Troubleshooting

- **"Not logged in"**: run `npm run login`. Sessions expire after about 7 days.
- **HTTP 403 on a friend**: their profile is private and you don't have access to it, or Beli changed something.
- **HTTP 429**: you're rate limited. Wait a minute, or raise `BELI_MIN_INTERVAL_MS`.
- **Something returns empty or 404**: Beli probably changed its API. Check the upstream projects below for updated endpoints.

## Development

```bash
npm test
```

This builds the server and runs end-to-end tests: the real CLI and MCP server over stdio, against a fake Beli backend (`test/fake-beli.mjs`) that mimics the documented response shapes. Nothing in the tests talks to the real Beli.

The code is in `src/`:
- `client.ts`: the HTTP client (auth, throttling, retries, cache)
- `tools.ts`: the MCP tools
- `social.ts`: user lookup and aggregation
- `format.ts`: trims responses down for the model
- `cli.ts`: the command-line entry point

## Credits

Endpoints, hosts, headers and response shapes come from these MIT-licensed projects:
- [ProjectBarks/beli-api](https://github.com/ProjectBarks/beli-api): OpenAPI spec and SDKs from observed traffic
- [jcjc-dev/beli-mcp](https://github.com/jcjc-dev/beli-mcp): an earlier Beli MCP; the bookmark payloads come from it
- [horse-3903/beli-api-spec](https://github.com/horse-3903/beli-api-spec): live-verified response shapes

Not affiliated with or endorsed by Beli.
