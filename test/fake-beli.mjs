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
  // First access token expires inside the client's 60s skew, forcing a refresh.
  const state = { password: "hunter2", accessTtl: 30 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : undefined;
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: json, auth: req.headers.authorization });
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
    send(404, { detail: `fake: no route ${req.method} ${p}` });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, url: `http://127.0.0.1:${server.address().port}` })));
}
