// A fake Beli backend with the response shapes documented by the reverse-engineering
// projects, so the whole MCP server can be exercised offline.
import { createServer } from "node:http";

export const ME = "11111111-1111-4111-8111-111111111111";
export const ALICE = "22222222-2222-4222-8222-222222222222";
export const BOB = "33333333-3333-4333-8333-333333333333"; // private: rankings 403

const biz = (id, name, neighborhood, cuisines, price = 2, city = "New York") => ({
  id, name, place_id: `gp_${id}`, status: "OPEN", city, borough: "Manhattan", neighborhood, country: "US",
  lat: 40.7, lng: -74, price, cuisines, website: `https://example.com/${id}`, phone_number: "+1555",
  has_res_links: true, businesshours_set: [{ open_day: 1 }], quick_link: "x", tz: "America/New_York",
});
export const B = {
  thai: biz(1, "Thai Diner", "Nolita", ["Thai"]),
  pizza: biz(2, "Joe's Pizza", "West Village", ["Pizza"], 1),
  sushi: biz(3, "Sushi Nakazawa", "West Village", ["Japanese", "Sushi"], 4),
  tacos: biz(4, "Los Tacos No. 1", "Chelsea", ["Mexican"], 1),
  ramen: biz(5, "Ivan Ramen", "Lower East Side", ["Japanese", "Ramen"], 2),
  bakery: biz(6, "Lysée", "Flatiron", ["Bakery"], 3),
  la: biz(7, "Bestia", "Arts District", ["Italian"], 3, "Los Angeles"),
};

const rank = (user, b, score, dates = ["2026-10-01"]) => ({
  id: b.id * 100 + user.charCodeAt(0), user, business: b, value: 2.5, category: "RES",
  created_dt: "2026-10-01T00:00:00Z", visit_dates: dates, latest_visit_date: dates.at(-1), score,
});
const RANKINGS = {
  [ME]: [rank(ME, B.thai, 9.1, ["2026-01-02", "2026-11-20"]), rank(ME, B.pizza, 7.4), rank(ME, B.tacos, 8.2)],
  [ALICE]: [rank(ALICE, B.thai, 8.0), rank(ALICE, B.pizza, 9.3), rank(ALICE, B.sushi, 9.6), rank(ALICE, B.ramen, 8.7), rank(ALICE, B.la, 9.0), rank(ALICE, B.tacos, 5.0)],
};
const bm = (user, b) => ({ id: b.id * 1000, user, business: b, category: "RES", start_dt: "2026-09-09T12:00:00Z" });
const WTT = {
  [ME]: [bm(ME, B.sushi), bm(ME, B.bakery)],
  [ALICE]: [bm(ALICE, B.bakery)],
  [BOB]: [bm(BOB, B.bakery), bm(BOB, B.thai)],
};
const FOLLOWS = [{ id: 1, follower: ME, followed: ALICE, status: "ACTIVE" }];
const PHOTOS = [];
const USERS = {
  [ME]: { id: ME, username: "pran", full_name: "Pran Test", first_name: "Pran", public: true },
  [ALICE]: { id: ALICE, username: "alice_eats", full_name: "Alice Smith", first_name: "Alice", public: true, photo: "p.jpg" },
  [BOB]: { id: BOB, username: "bobby", full_name: "Bob Jones", first_name: "Bob", public: false },
};

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const jwt = (userId, ttlSec) => `${b64({ alg: "none" })}.${b64({ user_id: userId, exp: Math.floor(Date.now() / 1000) + ttlSec })}.sig`;

export function startFake() {
  const log = [];
  let trendingHits = 0;
  let aliceRankingHits = 0;
  // First access token expires inside the client's 60s skew, forcing a refresh.
  const state = { password: "hunter2", accessTtl: 30, alerts: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    const contentType = req.headers["content-type"] ?? "";
    let json;
    try {
      json = body && !contentType.startsWith("multipart/") ? JSON.parse(body) : undefined;
    } catch {
      json = undefined;
    }
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: json, raw: body, contentType, auth: req.headers.authorization });
    const send = (code, data, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };
    if (!req.headers["user-agent"]?.includes("Mozilla") || !req.headers.origin) {
      return send(403, { detail: "You do not have permission to perform this action." });
    }
    const p = url.pathname;
    const q = (k) => url.searchParams.get(k);

    if (p === "/api/token/" && req.method === "POST") {
      if (json.password !== state.password || !(json.email === "me@example.com" || json.phone_no === "+15550001111")) {
        return send(401, { detail: "No active account found with the given credentials" });
      }
      return send(200, { access: jwt(ME, state.accessTtl), refresh: jwt(ME, 7 * 86400) });
    }
    if (p === "/api/token/refresh/" && req.method === "POST") return send(200, { access: jwt(ME, 1200) });

    const auth = req.headers.authorization ?? "";
    const claims = auth.startsWith("Bearer ") ? JSON.parse(Buffer.from(auth.split(".")[1], "base64url").toString()) : null;
    if (!claims || claims.exp * 1000 < Date.now()) return send(401, { detail: "Given token not valid" });

    let m;
    if (p === "/api/user/logged-in/") return send(200, { count: 1, results: [{ ...USERS[ME], home_city: "New York", email: "me@example.com" }] });
    if (p === "/api/get-ranking/") {
      if (!q("user") || !q("category")) return send(400, "Missing parameters");
      if (q("user") === BOB) return send(403, { detail: "private" });
      if (q("user") === ALICE && aliceRankingHits++ === 0) return send(405, "", { "retry-after": "1" });
      return send(200, { results: q("category") === "RES" ? RANKINGS[q("user")] ?? [] : [] });
    }
    if (p === "/api/get-bookmark/") return send(200, { Restaurants: WTT[q("user")] ?? [] });
    if (p === "/api/search-app/") {
      const term = (q("term") ?? "").toLowerCase();
      const preds = Object.values(B)
        .filter((b) => b.name.toLowerCase().includes(term))
        .map((b) => ({ place_id: b.place_id, structured_formatting: { main_text: b.name, secondary_text: `${b.neighborhood}, ${b.city}` }, business: b.id === 6 ? null : b.id }));
      if (term === "new spot") preds.push({ place_id: "gp_new", structured_formatting: { main_text: "New Spot", secondary_text: "Brooklyn" }, business: null });
      return send(200, { predictions: preds });
    }
    if (p === "/api/business/") {
      if (q("place_id") === "gp_new") return send(200, { results: [biz(99, "New Spot", "Williamsburg", ["Cafe"], 2, "Brooklyn")] });
      const b = Object.values(B).find((x) => x.place_id === q("place_id") || String(x.id) === q("id"));
      return b ? send(200, { results: [b] }) : send(405, { detail: "nope" });
    }
    if ((m = p.match(/^\/api\/following\/([^/]+)\/$/))) return send(200, { results: m[1] === ME ? [USERS[ALICE], USERS[BOB]] : [USERS[ME]] });
    if ((m = p.match(/^\/api\/followers\/([^/]+)\/$/))) return send(200, { results: [USERS[ALICE]] });
    if ((m = p.match(/^\/api\/user\/search\/[^/]+\/([^/]+)\/$/))) {
      const t = decodeURIComponent(m[1]).toLowerCase();
      return send(200, { count: 1, next: null, previous: null, results: Object.values(USERS).filter((u) => u.username.includes(t) || u.full_name.toLowerCase().includes(t)) });
    }
    if (p.startsWith("/api/corr/")) return send(200, { corr: 0.42, n: 3 });
    if (p.startsWith("/api/friends-bookmarked/")) return send(200, { results: [USERS[BOB]] });
    if (p.startsWith("/api/business-friend-text/")) return send(200, { text: "Alice and 2 others have been" });
    // Reservations: sushi (3) has two OpenTable slots on any date, the rest have none.
    const slot = (time, area, url = true) => ({
      platform_name: "OPENTABLE", time_display: time, real_datetime_of_slot: `2027-01-15 ${time === "7:00 PM" ? "19:00" : "19:30"}:00`,
      requires_credit_card: true, num_persons: 2, table_type_pill: "Seat", dining_area_name: area, venue_name: "Sushi Nakazawa",
      ...(url ? { booking_url: `https://www.opentable.com/book?t=${time}` } : {}),
      book_page_sections: [{ title: "Cancellation policy", body: "<p>Cancel 24h ahead or pay <b>$50</b>.</p>" }],
    });
    const sushiSlots = [slot("7:30 PM", "Counter", false), slot("7:00 PM", "Counter"), slot("7:00 PM", "Table")];
    if (p === "/api/business-res-availability/") {
      if (!q("business") || !q("date") || !q("table_size")) return send(400, "Missing parameters");
      return send(200, { results: { timeslots: q("business") === "3" ? sushiSlots : [] } });
    }
    if (p === "/api/businesses-res-availability/" && req.method === "POST") {
      const all_results = {};
      for (const id of json.business_ids) all_results[`${id}_${json.date}_${json.time}_${json.table_size}`] = { timeslots: id === 3 ? sushiSlots : [], empty_state_text: "" };
      return send(200, { all_results, num_businesses_loaded: json.business_ids.length, reservation_platforms: { 3: { name: "OPENTABLE" } }, error_count: 0 });
    }
    // Sushi (3) has a release schedule; alerts are stored only for places that do.
    const RELEASE = { id: 7, business: { id: 3, name: "Sushi Nakazawa" }, plain_text: "Reservations open 30 days in advance at 10:00AM ET on Resy" };
    if (p === "/api/reservation-release-time/") return send(200, { results: q("business") === "3" ? RELEASE : {} });
    if (p === "/api/reservation-reminder/" && req.method === "GET") return send(200, { results: state.alerts, count: state.alerts.length });
    if (p === "/api/reservation-reminder/" && req.method === "POST") {
      if (json?.business !== 3 || !json.reservation_date || json.user !== ME) return send(200, "");
      const alert = { id: 100 + state.alerts.length, reservation_release: RELEASE, reservation_date: json.reservation_date, notify_datetime: "2099-01-01T14:55:00Z", status: "PENDING", user: ME };
      state.alerts.push(alert);
      return send(201, alert);
    }
    if (p === "/api/business-res-booked-list/") return send(200, { upcoming: [], past: null });
    const posting = { id: 9, business: { id: 2, name: "Joe's Pizza", neighborhood: "West Village" }, num_persons: 4, table_type: "Indoor", status: "CLAIMED", reservation_date: "Fri, Jan 15, 2027", reservation_time: "8:00 PM" };
    if (p === "/api/reservation-posting/") return send(200, { count: q("claimed_by") ? 1 : 0, results: q("claimed_by") ? [posting] : [] });
    if (p === `/api/available-reservations/${ME}/`) return send(200, { results: [] });
    if (p === "/api/reservations-claimed-today/") return send(200, { results: [posting] });
    if (p === "/api/res-priority-data/") return send(200, { priority: 1, credits_available: 2, subtitle: "Share a reservation to level up" });
    if (p === "/api/rec-score/") return send(200, { results: { business: Number(q("business")), expected_percentile: 0.83, rank_count: 120, score_source: "model" } });
    if (p.startsWith("/api/newsfeed-data/")) {
      return send(200, { results: [{ id: 1, event_type: "RANK", sent_dt: "2026-12-01T00:00:00Z", user1: ALICE, title: "Alice ranked Sushi Nakazawa", body: "9.6", business: 3, score: 9.6, business_full: B.sushi, other: [{ id: 2 }], icon: null }] });
    }
    if (p.startsWith("/api/trending/")) {
      if (trendingHits++ === 0) return send(429, { detail: "slow down" }, { "retry-after": "1" });
      return send(200, [B.ramen, B.la, B.bakery]);
    }
    if (p.startsWith("/api/score-average/")) return send(200, { CITY: [{ value: "New York", count: 3, score: 8.2 }], CUISINE: [{ value: "Thai", count: 1, score: 9.1 }] });
    if (p === "/api/add-bookmark/" && req.method === "POST") {
      WTT[ME].push(bm(ME, Object.values(B).find((b) => b.id === json.business_id) ?? biz(json.business_id, "New Spot", "Williamsburg", ["Cafe"])));
      return send(200, undefined);
    }
    if (p === "/api/remove-bookmark/" && req.method === "PUT") {
      WTT[ME] = WTT[ME].filter((x) => x.business.id !== json.business_id);
      return send(200, { guide_items_removed: false });
    }
    // ---- discovery, lists, place depth, people and profile (shapes from live captures) ----
    if (p === "/api/top-cities/") return send(200, ["New York, NY", "Boston, MA"]);
    if (p === "/api/all-cities/") return send(200, { results: ["New York, NY", "Portland, OR", "Portland, ME", "Boston, MA"] });
    if (p === "/api/cuisine/all-cuisines/") return send(200, { results: [{ value: "Korean" }, { value: "Thai" }, { value: "Japanese" }] });
    if ((m = p.match(/^\/api\/popular-in-city\/[^/]+\/([^/]+)\/$/))) {
      return send(200, { results: decodeURIComponent(m[1]) === "New York, NY" ? [B.thai, B.sushi, B.ramen] : [] });
    }
    if (p === "/api/published-list/") {
      return send(200, { count: 2, next: null, previous: null, results: [
        { id: 10, title: "Top 10 NYC Ramen", description: "The top ramen spots in NYC", category: "RES", ranked: true, publish_dt: "2026-12-01T00:00:00Z", quick_link: "https://beliapp.co/list/x" },
        { id: 11, title: "Best Bakeries", description: "Pastry", category: "RES", ranked: false },
      ] });
    }
    if (p === "/api/published-list-item-new/") {
      if (!q("published_list")) return send(400, "No identifier");
      return send(200, { results: q("published_list") === "10" ? [
        { id: 1, business: B.ramen, rank: 2, published_list: 10 },
        { id: 2, business: B.thai, rank: 1, subtitle: "Nolita", published_list: 10 },
      ] : [] });
    }
    if (p === "/api/user-guide-list-view/") {
      return send(200, { user: USERS[ALICE], city: "New York, NY", list_field: "RANK",
        playlist: { id: Number(q("list_id")), name: "Alice's NYC", subtitle: "1 restaurant" },
        results: [{ id: 1, business: B.sushi, score: 9.6, notes: "omakase", favorite_dishes: [] }] });
    }
    if (p === "/api/user-guide/" || p === "/api/user-guide-items/") {
      if (!q("user_id")) return send(400, "Missing parameters");
      return send(200, { results: p === "/api/user-guide/" && q("user_id") === ALICE ? [{ id: 7, name: "Alice's NYC" }] : [] });
    }
    if ((m = p.match(/^\/api\/business-histogram-data\/(\d+)\/$/))) {
      const counts = Array(20).fill(0);
      counts[10] = 10; // 5.0-5.5
      [16, 17, 18, 19].forEach((i, k) => (counts[i] = [2, 3, 4, 1][k])); // 10 at 8.0+
      return send(200, { config: { buckets: counts.map((count, i) => ({ label: i ? "" : "0.0", count, color: "#000", heightPercent: 0 })), chartHeight: "10vh" } });
    }
    if (p.startsWith("/api/business-count-rated/")) return send(200, { count: 20 });
    if (p === "/api/dish-rec/") {
      return send(200, { results: [
        { id: 1, business: Number(q("business")), name: "Omakase", meta: "1.2k recommended", rec_type: 1, photo: { favorite_dish: true } },
        { id: 2, business: Number(q("business")), name: "Uni", meta: "300 recommended", rec_type: 1, photo: null },
      ] });
    }
    if (p.startsWith("/api/people-you-may-know-full/")) {
      return send(200, { results: [USERS[ALICE], { id: "44444444-4444-4444-8444-444444444444", username: "carol", full_name: "Carol Lee", public: true }] });
    }
    if (p.startsWith("/api/leaderboard/")) {
      return send(200, { results: { all_members: { RANK: [{ user: ALICE, count: 900 }, { user: "55555555-5555-4555-8555-555555555555", count: 800 }, { user: ME, count: 3 }] } } });
    }
    if (p === "/api/user/streak/") return send(200, { result: 4, photo_data: { field_name: "4_STREAK_COLLAGE", photo: null } });
    if (p.startsWith("/api/count-ranked-this-year/")) return send(200, 2);
    if (p.startsWith("/api/shared-meals/")) return send(200, 5);
    if (p.startsWith("/api/app-notification/")) {
      return send(200, { results: [
        { id: 1, event_type: "OTHER", body: "Top 10 NYC Ramen: see what made the list!", status: "UNREAD", sent_dt: "2026-12-10T00:00:00Z", internal_url: "/published-list/10", business: null },
        { id: 2, event_type: "FOLLOW", body: "Alice followed you", status: "READ", sent_dt: "2026-12-01T00:00:00Z", internal_url: null, business: null },
      ] });
    }
    if (p === "/api/user/user-referral-link/") return send(200, { referral_link: "https://beliapp.co/test" });

    // ---- writes: rankings, notes, follows, photos ----
    if (p === "/api/add-ranking/" && req.method === "POST") {
      const b = Object.values(B).find((x) => x.id === json.business_id);
      const row = { ...rank(ME, b, 8.5, json.visit_dates), id: 5000 + json.business_id };
      RANKINGS[ME].push(row);
      return send(200, { results: { id: row.id, user: ME, business: b, value: json.value, category: json.category, visit_dates: json.visit_dates, score: 8.5 }, score: 8.5, feed_item_id: 77 });
    }
    if (p === "/api/process-add-ranking/" && req.method === "POST") return send(200, { clear_playlists: false, unlocked_playlist_access: false });
    if ((m = p.match(/^\/api\/delete-ranking\/([^/]+)\/(\d+)\/$/)) && req.method === "PUT") {
      RANKINGS[ME] = RANKINGS[ME].filter((r) => r.id !== Number(m[2]));
      return send(200, { guide_items_removed: false });
    }
    if (p === "/api/data-user-business-text-new/" && req.method === "POST") return send(200, { status: "success", note_created: true });
    if (p === "/api/follow/" && req.method === "GET") {
      return send(200, { count: 0, results: FOLLOWS.filter((f) => f.follower === q("follower") && f.followed === q("followed")) });
    }
    if (p === "/api/follow/" && req.method === "POST") {
      const edge = { id: FOLLOWS.length + 1, follower: json.follower, followed: json.followed, status: "ACTIVE" };
      FOLLOWS.push(edge);
      return send(201, edge);
    }
    if ((m = p.match(/^\/api\/follow\/(\d+)\/$/)) && req.method === "PUT") {
      const edge = FOLLOWS.find((f) => f.id === Number(m[1]));
      edge.status = "INACTIVE";
      return send(200, edge);
    }
    if (p === "/api/user-business-photo/" && req.method === "GET") {
      return send(200, { results: PHOTOS.filter((x) => x.user === q("user") && String(x.business) === q("business")) });
    }
    if (p === "/api/user-business-photo/" && req.method === "POST") {
      const field = (name) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1];
      const photo = { id: 900 + PHOTOS.length, user: field("user"), business: Number(field("business")), description: field("description"), favorite_dish: field("favorite_dish") === "true", status: "ACTIVE", image: "https://photos.example/x.jpg", created_dt: "2026-12-20T00:00:00Z" };
      PHOTOS.push(photo);
      return send(201, { id: photo.id });
    }
    if ((m = p.match(/^\/api\/user-business-photo\/(\d+)\/$/)) && req.method === "PUT") {
      const photo = PHOTOS.find((x) => x.id === Number(m[1]));
      photo.status = json.status;
      return send(200, photo);
    }

    send(404, { detail: `fake: no route ${req.method} ${p}` });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, url: `http://127.0.0.1:${server.address().port}` })));
}
