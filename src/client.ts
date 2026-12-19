/**
 * A small client for Beli's private API.
 *
 * Endpoints, hosts and headers come from two MIT-licensed reverse-engineering
 * projects: github.com/ProjectBarks/beli-api and github.com/jcjc-dev/beli-mcp
 * (plus live response shapes from github.com/horse-3903/beli-api-spec).
 * Beli can change any of this without notice.
 */
import { decodeJwt, isExpired, loadSession, saveSession, type Session } from "./session.js";

export const HOSTS = {
  onboard: process.env.BELI_ONBOARD_URL ?? "https://backoffice-service-onboarding-t57o3dxfca-nn.a.run.app",
  api: process.env.BELI_API_URL ?? "https://backoffice-service-t57o3dxfca-nn.a.run.app",
};
type Host = keyof typeof HOSTS;

/** The API answers 403 to clients that don't send a browser User-Agent and an Origin. */
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

export class BeliError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BeliError";
  }
}

export class NotLoggedInError extends BeliError {
  constructor(detail = "") {
    super(
      `Not logged in to Beli${detail ? ` (${detail})` : ""}. ` +
        "Run `npx beli-mcp login` in a terminal (or `npm run login` in the project folder), then try again.",
    );
    this.name = "NotLoggedInError";
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;
type RequestOpts = { query?: Query; body?: unknown; auth?: boolean; cache?: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Business = {
  id: number;
  name: string;
  place_id?: string | null;
  city?: string | null;
  borough?: string | null;
  neighborhood?: string | null;
  country?: string | null;
  cuisines?: string[];
  price?: number | null;
  website?: string | null;
  phone_number?: string | null;
  lat?: number | null;
  lng?: number | null;
  [k: string]: unknown;
};

export type RankingRow = {
  id: number;
  user: string;
  business: Business;
  score?: number | null;
  value?: number | null;
  category?: string;
  visit_dates?: (string | null)[];
  latest_visit_date?: string | null;
};

export type BookmarkRow = { id: number; user: string; business: Business; category?: string; start_dt?: string };

export type BeliUser = {
  id: string;
  username?: string;
  full_name?: string;
  first_name?: string;
  last_name?: string;
  public?: boolean;
  [k: string]: unknown;
};

export class BeliClient {
  private session: Session | null = null;
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private cache = new Map<string, { at: number; value: unknown }>();

  readonly minIntervalMs = Number(process.env.BELI_MIN_INTERVAL_MS ?? 1000);
  readonly cacheTtlMs = Number(process.env.BELI_CACHE_TTL_MS ?? 5 * 60_000);
  private readonly userAgent = process.env.BELI_USER_AGENT ?? DEFAULT_USER_AGENT;

  // ---------- auth ----------

  /** Log in with an email address or a phone number (E.164, e.g. +15551234567). */
  async login(identifier: string, password: string): Promise<Session> {
    const id = identifier.trim();
    const body = id.includes("@")
      ? { email: id, password }
      : { phone_no: id.replace(/[^\d+]/g, ""), password };
    const data = (await this.raw("onboard", "POST", "/api/token/", { body, auth: false }).catch((e) => {
      if (e instanceof BeliError && e.status === 401) {
        throw new BeliError("Login failed (HTTP 401): wrong email/phone or password.", 401);
      }
      throw e;
    })) as {
      access?: string;
      refresh?: string;
    } | null;
    if (!data?.access || !data.refresh) throw new BeliError("Login failed: Beli returned no tokens.");
    const userId = decodeJwt(data.access).user_id;
    if (!userId) throw new BeliError("Login failed: could not read your user id from the token.");
    this.session = { access: data.access, refresh: data.refresh, userId, savedAt: new Date().toISOString() };
    this.loaded = true;
    await saveSession(this.session);
    return this.session;
  }

  private pendingToken: Promise<Session> | null = null;

  /** Single-flight wrapper so parallel calls share one refresh. */
  private ensureToken(): Promise<Session> {
    if (this.session && this.loaded && !isExpired(this.session.access)) return Promise.resolve(this.session);
    this.pendingToken ??= this.refreshSession().finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async refreshSession(): Promise<Session> {
    if (!this.loaded) {
      this.session = await loadSession();
      this.loaded = true;
    }
    const s = this.session;
    if (s && !isExpired(s.access)) return s;

    if (s && !isExpired(s.refresh, 0)) {
      const data = (await this.raw("onboard", "POST", "/api/token/refresh/", {
        body: { refresh: s.refresh },
        auth: false,
      }).catch(() => null)) as { access?: string; refresh?: string } | null;
      if (data?.access) {
        s.access = data.access;
        if (data.refresh) s.refresh = data.refresh;
        s.savedAt = new Date().toISOString();
        await saveSession(s);
        return s;
      }
    }

    // Optional non-interactive fallback: credentials in the environment.
    const ident = process.env.BELI_EMAIL ?? process.env.BELI_PHONE;
    if (ident && process.env.BELI_PASSWORD) return this.login(ident, process.env.BELI_PASSWORD);

    throw new NotLoggedInError(s ? "your saved session expired" : "no saved session");
  }

  async userId(): Promise<string> {
    return (await this.ensureToken()).userId;
  }

  // ---------- transport ----------

  /** Serialise requests and space them out: Beli throttles bursts with 429s. */
  private schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.lastRequestAt = Date.now();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private async raw(host: Host, method: string, path: string, opts: RequestOpts = {}): Promise<unknown> {
    const url = new URL(HOSTS[host] + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const cacheKey = `${method} ${url}`;
    const useCache = method === "GET" && opts.cache !== false;
    if (useCache) {
      const hit = this.cache.get(cacheKey);
      if (hit && Date.now() - hit.at < this.cacheTtlMs) return hit.value;
    }

    const auth = opts.auth !== false;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = auth ? (await this.ensureToken()).access : undefined;
      const res = await this.schedule(() =>
        fetch(url, {
          method,
          headers: {
            Accept: "application/json",
            "User-Agent": this.userAgent,
            Origin: "capacitor://localhost",
            Referer: "capacitor://localhost/",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
      );

      if (res.status === 401 && auth && !refreshed && this.session) {
        // Access token rejected early; force a refresh and retry once.
        this.session.access = "";
        refreshed = true;
        continue;
      }
      if ((res.status === 429 || res.status === 503) && attempt < 3) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt);
        continue;
      }

      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401 && auth) throw new NotLoggedInError("Beli rejected the saved token");
        const hint =
          res.status === 403
            ? " (Beli refused the request: private profile, or the API changed)"
            : res.status === 429
              ? " (rate limited: wait a minute and try again)"
              : "";
        throw new BeliError(`Beli ${method} ${path} -> HTTP ${res.status}${hint}: ${text.slice(0, 200)}`, res.status);
      }
      let value: unknown = null;
      if (text) {
        try {
          value = JSON.parse(text);
        } catch {
          value = text;
        }
      }
      if (useCache) this.cache.set(cacheKey, { at: Date.now(), value });
      else if (method !== "GET") this.cache.clear();
      return value;
    }
  }

  private get(path: string, query?: Query, host: Host = "api") {
    return this.raw(host, "GET", path, { query });
  }

  // ---------- reads ----------

  async me(): Promise<BeliUser & Record<string, unknown>> {
    const data = (await this.get("/api/user/logged-in/", undefined, "onboard")) as { results?: BeliUser[] } | BeliUser;
    const user = "results" in data && Array.isArray(data.results) ? data.results[0] : (data as BeliUser);
    if (!user) throw new BeliError("Could not load your Beli profile.");
    return user;
  }

  /** A user's ranked "Been" list for one category, with scores. */
  async rankings(user: string, category = "RES"): Promise<RankingRow[]> {
    const data = (await this.get("/api/get-ranking/", { user, category })) as { results?: RankingRow[] } | null;
    return data?.results ?? [];
  }

  /** A user's "Want to Try" list for one category. */
  async wantToTry(user: string, category = "RES"): Promise<BookmarkRow[]> {
    const data = await this.get("/api/get-bookmark/", { user, category });
    // Returned keyed by category label, e.g. { "Restaurants": [...] }.
    if (Array.isArray(data)) return data as BookmarkRow[];
    if (data && typeof data === "object") {
      const d = data as Record<string, unknown>;
      if (Array.isArray(d.results)) return d.results as BookmarkRow[];
      return Object.values(d).filter(Array.isArray).flat() as BookmarkRow[];
    }
    return [];
  }

  /** Place search. Predictions carry `business` (Beli id) inline when Beli already knows the place. */
  async searchPlaces(term: string, city?: string, coords?: string): Promise<SearchPrediction[]> {
    const data = (await this.get("/api/search-app/", {
      term,
      city: city ?? "",
      coords: coords ?? " ",
      user: await this.userId(),
    })) as { predictions?: SearchPrediction[] } | null;
    return data?.predictions ?? [];
  }

  /** Resolve a Google place_id to Beli's business (creates it on Beli's side if new). */
  async businessByPlaceId(placeId: string): Promise<Business | null> {
    const data = (await this.get("/api/business/", { place_id: placeId })) as { results?: Business[] } | Business | null;
    if (!data) return null;
    if ("results" in data && Array.isArray(data.results)) return data.results[0] ?? null;
    return "id" in data ? (data as Business) : null;
  }

  /** Business by Beli id. Some live tests saw 405 here, so callers treat failure as "unknown". */
  async businessById(id: number): Promise<Business | null> {
    const data = (await this.get("/api/business/", { id, from_business_page: "true" })) as
      | { results?: Business[] }
      | Business
      | null;
    if (!data) return null;
    if ("results" in data && Array.isArray(data.results)) return data.results[0] ?? null;
    return "id" in data ? (data as Business) : null;
  }

  async following(user: string): Promise<BeliUser[]> {
    return listOf<BeliUser>(await this.get(`/api/following/${user}/`));
  }

  async followers(user: string): Promise<BeliUser[]> {
    return listOf<BeliUser>(await this.get(`/api/followers/${user}/`));
  }

  async searchUsers(query: string): Promise<BeliUser[]> {
    const me = await this.userId();
    return listOf<BeliUser>(await this.get(`/api/user/search/${me}/${encodeURIComponent(query)}/`));
  }

  async tasteMatch(other: string): Promise<unknown> {
    return this.get(`/api/corr/${await this.userId()}/${other}/`);
  }

  async mutualWantToTry(other: string): Promise<unknown> {
    return this.get(`/api/mutual-bookmarks/${await this.userId()},${other}/`);
  }

  async friendsBookmarked(businessId: number): Promise<unknown> {
    return this.get(`/api/friends-bookmarked/${await this.userId()}/${businessId}/`);
  }

  async businessFriendText(businessId: number): Promise<unknown> {
    return this.get(`/api/business-friend-text/${await this.userId()}/${businessId}/`);
  }

  /** Beli's predicted score for you at a place you haven't ranked. */
  async recScore(businessId: number, category = "RES"): Promise<unknown> {
    return this.get("/api/rec-score/", { user: await this.userId(), business: businessId, category });
  }

  async feed(): Promise<unknown> {
    return this.get(`/api/newsfeed-data/${await this.userId()}/`);
  }

  async trending(): Promise<unknown> {
    return this.get(`/api/trending/${await this.userId()}/`);
  }

  async scoreAverages(user: string): Promise<unknown> {
    return this.get(`/api/score-average/${user}/ALL/`);
  }

  // ---------- cities, cuisines, discovery ----------

  /** Beli's headline cities, most active first. */
  async topCities(): Promise<string[]> {
    return listOf<string>(await this.get("/api/top-cities/"));
  }

  /** Every city Beli knows (tens of thousands). */
  async allCities(): Promise<string[]> {
    return listOf<string>(await this.get("/api/all-cities/"));
  }

  async cuisines(): Promise<string[]> {
    return listOf<{ value?: string }>(await this.get("/api/cuisine/all-cuisines/"))
      .map((c) => c.value)
      .filter((v): v is string => typeof v === "string");
  }

  /** Places popular on Beli in a city, as "City, ST" (e.g. "Boston, MA"). */
  async popularInCity(city: string): Promise<Business[]> {
    return listOf<Business>(await this.get(`/api/popular-in-city/${await this.userId()}/${encodeURIComponent(city)}/`));
  }

  /** Beli's curated published lists ("Top 12 Ramen in the U.S." and so on). */
  async publishedLists(): Promise<PublishedList[]> {
    return listOf<PublishedList>(await this.get("/api/published-list/", { user: await this.userId() }));
  }

  /** The places on one published list, in order. Published-list ids are not guide ids. */
  async publishedListItems(listId: number): Promise<PublishedListItem[]> {
    return listOf<PublishedListItem>(await this.get("/api/published-list-item-new/", { published_list: listId }));
  }

  /** One user guide in full (guide ids, not published-list ids): places with scores, notes and favourite dishes. */
  async listView(listId: number): Promise<ListView> {
    return (await this.get("/api/user-guide-list-view/", {
      list_id: listId,
      viewer: await this.userId(),
      check_user_access: "false",
      playlists_v2: "true",
      vguides: "true",
      ...GUIDE_FLAGS,
    })) as ListView;
  }

  async guides(user: string): Promise<Record<string, unknown>[]> {
    return listOf(await this.get("/api/user-guide/", { user_id: user, ...GUIDE_FLAGS }));
  }

  async guideItems(user: string): Promise<Record<string, unknown>[]> {
    return listOf(await this.get("/api/user-guide-items/", { user_id: user, ...GUIDE_FLAGS }));
  }

  // ---------- one place ----------

  /** Score histogram: how Beli members' scores for a place are spread (20 buckets, 0-10). */
  async scoreHistogram(businessId: number): Promise<{ label?: string; count?: number }[]> {
    const data = (await this.get(`/api/business-histogram-data/${businessId}/`)) as {
      config?: { buckets?: { label?: string; count?: number }[] };
    } | null;
    return data?.config?.buckets ?? [];
  }

  /** How many Beli members have ranked a place. */
  async countRated(businessId: number): Promise<number | null> {
    const data = (await this.get(`/api/business-count-rated/${businessId}/`)) as { count?: number } | null;
    return typeof data?.count === "number" ? data.count : null;
  }

  /** Dishes Beli members recommend at a place. */
  async dishRecs(businessId: number): Promise<DishRec[]> {
    return listOf<DishRec>(await this.get("/api/dish-rec/", { business: businessId }));
  }

  // ---------- people and profile ----------

  async peopleYouMayKnow(): Promise<BeliUser[]> {
    return listOf<BeliUser>(await this.get(`/api/people-you-may-know-full/${await this.userId()}/`));
  }

  /** All-members leaderboard by places ranked: [{ user, count }]. */
  async leaderboard(): Promise<{ user: string; count: number }[]> {
    const data = (await this.get(`/api/leaderboard/${await this.userId()}/RANK/all_members/`)) as {
      results?: { all_members?: { RANK?: { user: string; count: number }[] } };
    } | null;
    return data?.results?.all_members?.RANK ?? [];
  }

  /** Your current ranking streak (weeks). */
  async streak(): Promise<number | null> {
    const data = (await this.get("/api/user/streak/", { user: await this.userId() })) as { result?: number } | null;
    return typeof data?.result === "number" ? data.result : null;
  }

  async rankedThisYear(user: string): Promise<number | null> {
    const data = await this.get(`/api/count-ranked-this-year/${user}/`);
    return typeof data === "number" ? data : null;
  }

  /** Number of meals you and another user have logged together. */
  async sharedMeals(other: string): Promise<unknown> {
    return this.get(`/api/shared-meals/${await this.userId()}/${other}/`);
  }

  async notifications(): Promise<Record<string, unknown>[]> {
    return listOf(await this.get(`/api/app-notification/${await this.userId()}/`, undefined));
  }

  async referralLink(): Promise<string | null> {
    const data = (await this.get("/api/user/user-referral-link/")) as { referral_link?: string } | null;
    return data?.referral_link ?? null;
  }

  // ---------- writes ----------

  async addWantToTry(businessId: number, category = "RES"): Promise<unknown> {
    return this.raw("api", "POST", "/api/add-bookmark/", {
      body: {
        user_id: await this.userId(),
        business_id: businessId,
        source_id: null,
        category,
        res_notifs_enabled: false,
        display: true,
        start_dt: new Date().toString(),
      },
    });
  }

  async removeWantToTry(businessId: number, category = "RES"): Promise<unknown> {
    return this.raw("api", "PUT", "/api/remove-bookmark/", {
      query: { supports_guide_item_cleanup: "true" },
      body: { user_id: await this.userId(), business_id: businessId, category, display: true },
    });
  }
}

/** Query flags the app sends to the guide endpoints; without them Beli answers empty or 400. */
const GUIDE_FLAGS = {
  supports_no_guide_category: "true",
  supports_no_guide_city: "true",
  supports_collab_guides: "true",
};

export type PublishedList = {
  id: number;
  title?: string;
  description?: string;
  category?: string;
  ranked?: boolean;
  quick_link?: string;
  keywords?: unknown;
  status?: string;
  publish_dt?: string;
  [k: string]: unknown;
};

export type PublishedListItem = {
  id: number;
  business?: Business | null;
  rank?: number | null;
  subtitle?: string | null;
  description?: string | null;
  published_list?: number;
  [k: string]: unknown;
};

export type ListView = {
  user?: BeliUser;
  city?: string | null;
  list_field?: string;
  playlist?: { id?: number; name?: string; full_title?: string; subtitle?: string; [k: string]: unknown };
  results?: {
    id?: number;
    business?: Business;
    score?: number | null;
    notes?: string | null;
    favorite_dishes?: unknown;
    [k: string]: unknown;
  }[];
};

export type DishRec = {
  id: number;
  business: number;
  name: string;
  meta?: string;
  rec_type?: number;
  photo?: { favorite_dish?: boolean; image?: string } | null;
};

export type SearchPrediction = {
  place_id: string;
  description?: string;
  structured_formatting?: { main_text?: string; secondary_text?: string };
  business?: number | null;
  types?: string[];
  default_category?: string | null;
  [k: string]: unknown;
};

function listOf<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object" && Array.isArray((data as { results?: unknown }).results)) {
    return (data as { results: T[] }).results;
  }
  return [];
}
