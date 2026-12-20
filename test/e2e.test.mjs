// End-to-end: real CLI + real MCP server over stdio, against the fake Beli backend.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFake, ME } from "./fake-beli.mjs";

const run = promisify(execFile);
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
let fake, env, client;

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  if (r.isError) return { error: text };
  return JSON.parse(text);
};

const connect = async (extraEnv = {}) => {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI], env: { ...env, ...extraEnv }, stderr: "ignore" }));
  return c;
};

before(async () => {
  fake = await startFake();
  const dir = await mkdtemp(join(tmpdir(), "beli-mcp-test-"));
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    BELI_SESSION_FILE: join(dir, "session.json"),
    BELI_API_URL: fake.url,
    BELI_ONBOARD_URL: fake.url,
    BELI_MIN_INTERVAL_MS: "0",
    BELI_NO_KEYCHAIN: "1", // never touch the real system keychain from tests
  };
});

after(async () => {
  await client?.close();
  fake.server.close();
});

test("tools refuse politely before login", async () => {
  client = await connect();
  const r = await call("whoami");
  assert.match(r.error, /Not logged in.*beli-mcp login/);
  await client.close();
  client = undefined;
});

test("login with a wrong password fails and stores nothing", async () => {
  await assert.rejects(
    run(process.execPath, [CLI, "login"], { env: { ...env, BELI_EMAIL: "me@example.com", BELI_PASSWORD: "nope" } }),
    /401/,
  );
  await assert.rejects(stat(env.BELI_SESSION_FILE));
});

test("login saves tokens only, with private permissions", async () => {
  const { stdout } = await run(process.execPath, [CLI, "login"], {
    env: { ...env, BELI_PHONE: "+1 (555) 000-1111", BELI_PASSWORD: "hunter2" },
  });
  assert.match(stdout, /Logged in as Pran Test \(@pran\)/);
  const saved = JSON.parse(await readFile(env.BELI_SESSION_FILE, "utf8"));
  // The login name is kept so a remembered keychain password can renew the session; never the password.
  assert.deepEqual(Object.keys(saved).sort(), ["access", "identifier", "refresh", "savedAt", "userId"]);
  assert.equal(saved.identifier, "+1 (555) 000-1111");
  assert.equal(saved.userId, ME);
  assert.ok(!JSON.stringify(saved).includes("hunter2"));
  assert.equal((await stat(env.BELI_SESSION_FILE)).mode & 0o777, 0o600);
  const phoneLogin = fake.log.find((r) => r.path === "/api/token/" && r.body.phone_no);
  assert.equal(phoneLogin.body.phone_no, "+15550001111");
});

test("refresh without a remembered password explains what to do", async () => {
  const r = await run(process.execPath, [CLI, "refresh"], { env }).catch((e) => e);
  assert.match(`${r.stdout ?? ""}${r.stderr ?? ""}${r.message ?? ""}`, /remember/i);
});

test("read-only by default: write tools hidden", async () => {
  client = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ["whoami", "get_rankings", "get_want_to_try", "search_places", "place_info", "friends_top_picks", "plan_group_meal", "compare_taste", "mutual_want_to_try", "get_feed", "get_trending", "find_people", "get_following", "get_followers", "get_taste_stats",
    "list_cities", "list_cuisines", "popular_in_city", "browse_lists", "read_list", "read_guide", "get_guides", "place_score_distribution", "dish_recommendations", "people_you_may_know", "leaderboard", "get_profile_stats", "shared_meals", "get_notifications", "get_referral_link"]) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  assert.ok(!names.includes("add_want_to_try"));
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), ["taste_report", "where_to_eat"]);
});

test("whoami refreshes the short-lived token and reports list sizes", async () => {
  const r = await call("whoami");
  assert.equal(r.username, "pran");
  assert.equal(r.restaurants_ranked, 3);
  assert.equal(r.restaurants_want_to_try, 2);
  assert.ok(fake.log.some((x) => x.path === "/api/token/refresh/"), "expected a token refresh");
  const authed = fake.log.filter((x) => x.path === "/api/get-ranking/");
  assert.ok(authed.every((x) => x.auth?.startsWith("Bearer ")));
});

test("get_rankings: sorting, filters, friend lookup by name", async () => {
  const mine = await call("get_rankings");
  assert.deepEqual(mine.places.map((p) => p.name), ["Thai Diner", "Los Tacos No. 1", "Joe's Pizza"]);
  assert.equal(mine.places[0].visits, 2);
  assert.equal(mine.places[0].area, "Nolita, Manhattan, New York");
  assert.ok(!("businesshours_set" in mine.places[0]));

  const recent = await call("get_rankings", { sort: "recent", limit: 1 });
  assert.equal(recent.places[0].name, "Thai Diner");

  const alice = await call("get_rankings", { user: "Alice", area: "west village", min_score: 9.5 });
  assert.equal(alice.user, "Alice Smith");
  assert.deepEqual(alice.places.map((p) => p.name), ["Sushi Nakazawa"]);
  assert.equal(alice.places[0].price, "$$$$");

  const byUsername = await call("get_rankings", { user: "@alice_eats", cuisine: "japanese" });
  assert.equal(byUsername.total_matching, 2);
});

test("private friend gives a clear error", async () => {
  const r = await call("get_rankings", { user: "bobby" });
  assert.match(r.error, /403.*private profile/);
});

test("get_want_to_try for me and a friend", async () => {
  const mine = await call("get_want_to_try");
  assert.deepEqual(mine.places.map((p) => p.name), ["Sushi Nakazawa", "Lysée"]);
  assert.equal(mine.places[0].added, "2026-09-09");
  const bob = await call("get_want_to_try", { user: "Bob" });
  assert.equal(bob.total_matching, 2);
});

test("search_places returns ids and place_ids", async () => {
  const r = await call("search_places", { query: "sushi" });
  assert.deepEqual(r[0], { name: "Sushi Nakazawa", address: "West Village, New York", business_id: 3, place_id: "gp_3" });
  const s = fake.log.findLast((x) => x.path === "/api/search-app/");
  assert.equal(s.query.user, ME);
});

test("place_info combines your status, prediction and friends", async () => {
  const been = await call("place_info", { name: "thai diner" });
  assert.equal(been.place.name, "Thai Diner");
  assert.deepEqual(been.you, { been: true, your_score: 9.1, visits: 2 });
  assert.equal(been.beli_predicted_score_for_you, undefined);
  assert.deepEqual(been.friends_summary, { text: "Alice and 2 others have been" });

  const notYet = await call("place_info", { business_id: 3 });
  assert.deepEqual(notYet.you, { been: false, on_want_to_try: true });
  assert.equal(notYet.beli_predicted_score_for_you.results.expected_percentile, 0.83);
  assert.equal(notYet.friends_who_want_to_go.results[0].username, "bobby");
  assert.equal(notYet.place.website, "https://example.com/3");

  const viaPlaceId = await call("place_info", { name: "Lysée" });
  assert.equal(viaPlaceId.place.business_id, 6);
});

test("friends_top_picks excludes where I've been and skips private friends", async () => {
  const r = await call("friends_top_picks", { city: "new york" });
  const names = r.picks.map((p) => p.name);
  assert.deepEqual(names, ["Sushi Nakazawa", "Ivan Ramen"]);
  assert.equal(r.picks[0].on_your_want_to_try, true);
  assert.deepEqual(r.picks[0].friends_who_love_it, ["Alice Smith (9.6)"]);
  assert.equal(r.friends_read, 1);
  assert.match(r.skipped[0], /Bob Jones/);

  const withBeen = await call("friends_top_picks", { include_been: true, min_score: 9 });
  assert.ok(withBeen.picks.some((p) => p.name === "Joe's Pizza" && p.your_score === 7.4));
});

test("plan_group_meal ranks shared wishlist then safe bets", async () => {
  const r = await call("plan_group_meal", { friends: ["alice_eats"] });
  assert.deepEqual(r.group, ["you", "Alice Smith"]);
  assert.equal(r.shared_wishlist[0].name, "Lysée");
  assert.deepEqual(r.shared_wishlist[0].want_to_go, ["you", "Alice Smith"]);
  const sushi = r.shared_wishlist.find((p) => p.name === "Sushi Nakazawa");
  assert.deepEqual(sushi.already_been, ["Alice Smith (9.6)"]);
  const bets = r.safe_bets.map((p) => p.name);
  assert.ok(bets.includes("Ivan Ramen") && bets.includes("Bestia"));
  assert.ok(!bets.includes("Thai Diner"), "both have been to Thai Diner");

  const nyc = await call("plan_group_meal", { friends: ["alice_eats"], city: "los angeles" });
  assert.deepEqual(nyc.safe_bets.map((p) => p.name), ["Bestia"]);
});

test("compare_taste computes overlap locally and includes Beli's match", async () => {
  const r = await call("compare_taste", { user: "alice" });
  assert.equal(r.friend, "Alice Smith");
  assert.equal(r.places_both_ranked, 3);
  assert.deepEqual(r.beli_taste_match, { corr: 0.42, n: 3 });
  assert.equal(r.biggest_disagreements[0].name, "Los Tacos No. 1");
  assert.equal(typeof r.score_correlation, "number");
  assert.deepEqual(r.your_favourites_they_havent_tried, []);
  assert.equal(r.their_favourites_you_havent_tried[0].name, "Sushi Nakazawa");
});

test("mutual_want_to_try", async () => {
  const r = await call("mutual_want_to_try", { user: "Alice Smith" });
  assert.deepEqual(r.places.map((p) => p.name), ["Lysée"]);
});

test("people tools", async () => {
  const f = await call("get_following");
  assert.equal(f.count, 2);
  assert.deepEqual(f.people[1], { user_id: "33333333-3333-4333-8333-333333333333", username: "bobby", name: "Bob Jones", private: true });
  assert.equal((await call("get_followers")).count, 1);
  assert.equal((await call("find_people", { query: "ali" }))[0].username, "alice_eats");
  assert.match((await call("get_rankings", { user: "nobody-here" })).error, /Couldn't find/);
});

test("feed, trending (with a 429 retry) and stats", async () => {
  const feed = await call("get_feed");
  assert.equal(feed[0].place.name, "Sushi Nakazawa");
  assert.equal(feed[0].grouped_items, 1);
  const t = await call("get_trending", { city: "new york" });
  assert.deepEqual(t.map((b) => b.name), ["Ivan Ramen", "Lysée"]);
  assert.equal(fake.log.filter((x) => x.path.startsWith("/api/trending/")).length, 2);
  const s = await call("get_taste_stats");
  assert.equal(s.stats.CITY[0].value, "New York");
});

test("cities, cuisines and popular places", async () => {
  assert.deepEqual((await call("list_cities")).top_cities, ["New York, NY", "Boston, MA"]);
  const portland = await call("list_cities", { query: "portland" });
  assert.deepEqual(portland.cities, ["Portland, OR", "Portland, ME"]);
  assert.deepEqual((await call("list_cuisines", { query: "kor" })).cuisines, ["Korean"]);

  const pop = await call("popular_in_city", { city: "New York, NY" });
  assert.deepEqual(pop.places.map((x) => x.name), ["Thai Diner", "Sushi Nakazawa", "Ivan Ramen"]);
  assert.equal(pop.places[0].your_score, 9.1);
  assert.equal(pop.places[1].on_your_want_to_try, true);
  const fresh = await call("popular_in_city", { city: "New York, NY", hide_been: true });
  assert.ok(!fresh.places.some((x) => x.name === "Thai Diner"));
});

test("published lists, guides and the two list readers", async () => {
  const lists = await call("browse_lists", { query: "ramen" });
  assert.equal(lists.total_matching, 1);
  assert.deepEqual(lists.lists[0], { list_id: 10, title: "Top 10 NYC Ramen", description: "The top ramen spots in NYC", category: "RES", ranked: true, published: "2026-12-01", link: "https://beliapp.co/list/x" });

  // read_list sorts by Beli's rank and uses the published-list item endpoint, not the guide one.
  const list = await call("read_list", { list_id: 10 });
  assert.equal(list.title, "Top 10 NYC Ramen");
  assert.deepEqual(list.places.map((x) => [x.position, x.name]), [[1, "Thai Diner"], [2, "Ivan Ramen"]]);
  assert.equal(list.places[0].your_score, 9.1);
  assert.equal(fake.log.findLast((x) => x.path === "/api/published-list-item-new/").query.published_list, "10");

  const guide = await call("read_guide", { guide_id: 7 });
  assert.equal(guide.title, "Alice's NYC");
  assert.equal(guide.by.username, "alice_eats");
  assert.deepEqual(guide.places[0], { position: 1, business_id: 3, name: "Sushi Nakazawa", area: "West Village, Manhattan, New York", cuisines: ["Japanese", "Sushi"], price: "$$$$", score: 9.6, notes: "omakase", on_your_want_to_try: true });

  const g = await call("get_guides", { user: "alice" });
  assert.equal(g.count, 1);
  assert.equal(fake.log.findLast((x) => x.path === "/api/user-guide/").query.user_id, "22222222-2222-4222-8222-222222222222");
});

test("place depth: score distribution and dishes", async () => {
  const d = await call("place_score_distribution", { business_id: 3 });
  assert.equal(d.members_ranked, 20);
  assert.equal(d.share_scoring_8_plus, 0.5);
  assert.equal(d.histogram.length, 20);
  assert.deepEqual(d.histogram[16], { range: "8.0-8.5", count: 2 });

  const byName = await call("dish_recommendations", { name: "sushi nakazawa" });
  assert.equal(byName.business_id, 3);
  assert.deepEqual(byName.dishes, [
    { dish: "Omakase", popularity: "1.2k recommended", a_members_favourite: true },
    { dish: "Uni", popularity: "300 recommended" },
  ]);
});

test("reservations: availability, many places, yours and the marketplace", async () => {
  const one = await call("check_availability", { business_id: 3, date: "2099-01-15", party_size: 2 });
  assert.equal(one.place, "Sushi Nakazawa");
  assert.equal(one.platform, "OpenTable");
  assert.equal(one.credit_card_required, true);
  assert.equal(one.cancellation_policy, "Cancel 24h ahead or pay $50 .");
  // Two areas at 7:00 merge into one line, sorted before 7:30; a link from any area is kept.
  assert.deepEqual(one.times, [
    { time: "7:00 PM", seating: ["Counter", "Table"], booking_link: "https://www.opentable.com/book?t=7:00 PM" },
    { time: "7:30 PM", seating: ["Counter"] },
  ]);
  const late = await call("check_availability", { business_id: 3, date: "2099-01-15", after: "19:15" });
  assert.deepEqual(late.times.map((t) => t.time), ["7:30 PM"]);
  const none = await call("check_availability", { business_id: 1, date: "2099-01-15" });
  assert.equal(none.open_times, 0);
  assert.match(none.message, /No open tables/);
  const past = await call("check_availability", { business_id: 3, date: "2000-01-01" });
  assert.match(past.error, /in the past/);

  const many = await call("find_tables", { date: "2099-01-15", time: "19:00", business_ids: [1, 3, 5] });
  assert.equal(many.checked, 3);
  assert.equal(many.with_tables, 1);
  assert.equal(many.places[0].business_id, 3);
  assert.equal(many.no_tables.length, 2);
  assert.match(many.how_to_book, /does not place bookings/);
  const missing = await call("find_tables", { date: "2099-01-15", time: "19:00" });
  assert.match(missing.error, /business_ids/);

  const mine = await call("my_reservations");
  assert.deepEqual(mine.claimed.map((c) => c.place), ["Joe's Pizza"]);
  assert.deepEqual(mine.sharing_priority, { level: 1, credits_available: 2, note: "Share a reservation to level up" });
  const market = await call("shared_reservations");
  assert.deepEqual(market.claimable_now, []);
  assert.equal(market.claimed_today[0].when, "Fri, Jan 15, 2027 8:00 PM");
});

test("release_schedule: exact drop time in the restaurant's zone, across DST", async () => {
  const rule = await call("release_schedule", { business_id: 3 });
  assert.equal(rule.known, true);
  assert.equal(rule.platform, "Resy");
  assert.equal(rule.date, undefined);
  // Dinner Apr 10, 2099: 30 days back is Mar 11, 10:00 EDT (DST started Mar 8, 2099) = 14:00 UTC.
  const spring = await call("release_schedule", { business_id: 3, date: "2099-04-10" });
  assert.equal(spring.tables_release_at_utc, "2099-03-11T14:00:00.000Z");
  assert.match(spring.tables_release_at, /Mar 11, 10:00 AM EDT/);
  assert.equal(spring.already_open, false);
  // Dinner Jan 30, 2099: Dec 31, 2098 at 10:00 EST = 15:00 UTC.
  const winter = await call("release_schedule", { business_id: 3, date: "2099-01-30" });
  assert.equal(winter.tables_release_at_utc, "2098-12-31T15:00:00.000Z");
  const unknown = await call("release_schedule", { business_id: 1, date: "2099-01-30" });
  assert.equal(unknown.known, false);
  // check_availability surfaces the rule too.
  const avail = await call("check_availability", { business_id: 3, date: "2099-01-15" });
  assert.match(avail.release_rule, /30 days in advance/);
});

test("people, leaderboard, profile, notifications, referral", async () => {
  // Alice is already followed, so only Carol is suggested.
  const pymk = await call("people_you_may_know");
  assert.deepEqual(pymk.people.map((x) => x.username), ["carol"]);

  const lb = await call("leaderboard");
  assert.equal(lb.your_position, 3);
  assert.equal(lb.top[0].who, "Alice Smith");
  assert.equal(lb.top[1].user_id, "55555555-5555-4555-8555-555555555555");
  assert.equal(lb.top[2].who, "you");

  const s = await call("get_profile_stats");
  assert.equal(s.username, "pran");
  assert.equal(s.restaurants_ranked, 3);
  assert.equal(s.ranked_this_year, 2);
  assert.equal(s.streak, 4);
  assert.equal(s.your_average_score, 8.2);

  assert.deepEqual(await call("shared_meals", { user: "alice" }), { friend: "Alice Smith", shared_meals: 5 });

  const n = await call("get_notifications");
  assert.equal(n.unread, 1);
  assert.equal(n.notifications[0].list_id, 10);
  assert.equal((await call("get_notifications", { unread_only: true })).notifications.length, 1);

  assert.deepEqual(await call("get_referral_link"), { referral_link: "https://beliapp.co/test" });
});

test("writes need BELI_ALLOW_WRITES=1, then add/remove work", async () => {
  await client.close();
  client = await connect({ BELI_ALLOW_WRITES: "1" });
  const { tools } = await client.listTools();
  const add = tools.find((t) => t.name === "add_want_to_try");
  assert.equal(add.annotations.readOnlyHint, false);
  assert.equal(tools.find((t) => t.name === "remove_want_to_try").annotations.destructiveHint, true);

  const r = await call("add_want_to_try", { place_id: "gp_new" });
  assert.deepEqual(r, { added: true, business_id: 99, name: "New Spot" });
  const post = fake.log.findLast((x) => x.path === "/api/add-bookmark/");
  assert.equal(post.body.user_id, ME);
  assert.equal(post.body.category, "RES");
  // Cache is cleared after a write, so the list shows the new place.
  const wtt = await call("get_want_to_try");
  assert.ok(wtt.places.some((p) => p.name === "New Spot"));

  assert.deepEqual(await call("remove_want_to_try", { business_id: 99 }), { removed: true, business_id: 99 });
  const put = fake.log.findLast((x) => x.path === "/api/remove-bookmark/");
  assert.equal(put.query.supports_guide_item_cleanup, "true");
  assert.ok(!(await call("get_want_to_try")).places.some((p) => p.name === "New Spot"));
});

test("ranking, notes, follows and photos (writes on)", async () => {
  // Still connected with BELI_ALLOW_WRITES=1 from the previous test.
  const { tools } = await client.listTools();
  for (const n of ["rank_place", "delete_ranking", "set_place_notes", "follow_user", "unfollow_user", "upload_photo", "delete_photo"]) {
    const t = tools.find((x) => x.name === n);
    assert.ok(t, `missing ${n}`);
    assert.equal(t.annotations.readOnlyHint, false);
  }
  for (const n of ["delete_ranking", "unfollow_user", "delete_photo"]) assert.equal(tools.find((x) => x.name === n).annotations.destructiveHint, true);

  // Rank by name, with a note; the app's sentiment seed and flags go out, then process-add-ranking.
  const r = await call("rank_place", { name: "sushi nakazawa", sentiment: "liked", visit_date: "2026-12-18", notes: "omakase was unreal" });
  assert.equal(r.ranked, true);
  assert.equal(r.ranking_id, 5003);
  assert.equal(r.score, 8.5);
  assert.equal(r.place.name, "Sushi Nakazawa");
  assert.equal(r.note_saved, true);
  const add = fake.log.findLast((x) => x.path === "/api/add-ranking/");
  assert.equal(add.query.playlists_v2, "true");
  assert.equal(add.body.value, 2.5);
  assert.deepEqual(add.body.visit_dates, ["2026-12-18"]);
  assert.equal(add.body.user_id, ME);
  assert.equal(add.body.version_supports_multi_category, true);
  assert.ok(fake.log.some((x) => x.path === "/api/process-add-ranking/"));
  const noteReq = fake.log.findLast((x) => x.path === "/api/data-user-business-text-new/");
  assert.deepEqual(noteReq.body, { user: ME, business: 3, field_name: "NOTES", value: "omakase was unreal" });
  assert.ok((await call("get_rankings")).places.some((x) => x.name === "Sushi Nakazawa"));

  // Already ranked: refuse instead of double-posting.
  assert.match((await call("rank_place", { business_id: 1, sentiment: "fine" })).error, /already ranked Thai Diner/);

  const del = await call("delete_ranking", { business_id: 3 });
  assert.deepEqual(del, { deleted: true, ranking_id: 5003, place: { business_id: 3, name: "Sushi Nakazawa", area: "West Village, Manhattan, New York", cuisines: ["Japanese", "Sushi"], price: "$$$$" }, score_was: 8.5 });
  assert.equal(fake.log.findLast((x) => x.path.startsWith("/api/delete-ranking/")).method, "PUT");
  assert.ok(!(await call("get_rankings")).places.some((x) => x.name === "Sushi Nakazawa"));
  assert.match((await call("delete_ranking", { business_id: 3 })).error, /haven't ranked/);

  assert.deepEqual(await call("set_place_notes", { business_id: 1, text: "get the khao soi" }), { saved: true, business_id: 1, text: "get the khao soi" });

  // Follow edges: already following Alice; unfollow sends PUT with unfollow_dt; follow again POSTs.
  assert.deepEqual(await call("follow_user", { user: "alice_eats" }), { following: true, already: true, user: "Alice Smith" });
  assert.equal((await call("unfollow_user", { user: "alice_eats" })).following, false);
  assert.ok(fake.log.findLast((x) => x.path === "/api/follow/1/").body.unfollow_dt);
  assert.equal((await call("unfollow_user", { user: "alice_eats" })).already, true);
  const f = await call("follow_user", { user: "alice_eats" });
  assert.deepEqual(f, { following: true, user: "Alice Smith", user_id: "22222222-2222-4222-8222-222222222222" });
  assert.deepEqual(fake.log.findLast((x) => x.path === "/api/follow/" && x.method === "POST").body, { follower: ME, followed: "22222222-2222-4222-8222-222222222222" });

  // Photos: multipart upload with the app's fields, list, soft delete.
  const img = join(env.HOME, "dish.jpg");
  await writeFile(img, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]));
  const up = await call("upload_photo", { business_id: 3, image_path: img, caption: "uni", favorite_dish: true });
  assert.equal(up.uploaded, true);
  const post = fake.log.findLast((x) => x.path === "/api/user-business-photo/" && x.method === "POST");
  assert.match(post.contentType, /^multipart\/form-data; boundary=/);
  assert.match(post.raw, /name="image"; filename="dish.jpg"\r\nContent-Type: image\/jpeg/);
  assert.match(post.raw, /name="user"\r\n\r\n11111111-1111-4111-8111-111111111111/);
  const listed = await call("list_my_photos", { business_id: 3 });
  assert.equal(listed.count, 1);
  assert.deepEqual(listed.photos[0], { photo_id: up.photo_id, caption: "uni", favorite_dish: true, added: "2026-12-20", url: "https://photos.example/x.jpg" });
  assert.deepEqual(await call("delete_photo", { photo_id: up.photo_id }), { deleted: true, photo_id: up.photo_id });
  assert.deepEqual(fake.log.findLast((x) => x.path === `/api/user-business-photo/${up.photo_id}/`).body, { status: "DELETED" });
  assert.equal((await call("list_my_photos", { business_id: 3 })).count, 0);
  assert.match((await call("upload_photo", { business_id: 3, image_path: join(env.HOME, "notes.txt") })).error, /Unsupported image type/);
});

test("throttled friend reads fail fast with a clear message", async () => {
  fake.state.throttle = true;
  try {
    const t0 = Date.now();
    const r = await call("friends_top_picks", { include_been: true });
    assert.match(r.error, /temporarily limiting reads of other people's lists/);
    // One ~5 s stall, then every other friend is skipped at once (not 5 s each, no retries).
    assert.ok(Date.now() - t0 < 9000, `took ${Date.now() - t0} ms`);
    const again = Date.now();
    assert.match((await call("compare_taste", { user: "alice" })).error ?? "", /temporarily limiting/);
    assert.ok(Date.now() - again < 2000);
    // Your own data still works.
    assert.ok((await call("get_rankings")).places.length > 0);
  } finally {
    fake.state.throttle = false;
  }
});

test("cli whoami, tools and logout", async () => {
  const who = await run(process.execPath, [CLI, "whoami"], { env });
  assert.match(who.stdout, /@pran/);
  const tools = await run(process.execPath, [CLI, "tools"], { env });
  assert.match(tools.stdout, /friends_top_picks/);
  await run(process.execPath, [CLI, "logout"], { env });
  await assert.rejects(stat(env.BELI_SESSION_FILE));
});
