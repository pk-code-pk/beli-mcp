/**
 * A small client for Beli's private API.
 *
 * Endpoints, hosts and headers come from two MIT-licensed reverse-engineering
 * projects: github.com/ProjectBarks/beli-api and github.com/jcjc-dev/beli-mcp
 * (plus live response shapes from github.com/horse-3903/beli-api-spec).
 * Beli can change any of this without notice.
 */
import { decodeJwt, isExpired, loadSession, saveSession, type Session } from "./session.js";
import { loadPassword } from "./keychain.js";

/** Minimum gap between automatic re-logins: one failure must never become a login loop. */
const AUTO_LOGIN_COOLDOWN_MS = 60 * 60_000;

export const HOSTS = {
  onboard: process.env.BELI_ONBOARD_URL ?? "https://backoffice-service-onboarding-t57o3dxfca-nn.a.run.app",
  api: process.env.BELI_API_URL ?? "https://backoffice-service-t57o3dxfca-nn.a.run.app",
};
type Host = keyof typeof HOSTS;

/** The API answers 403 to clients that don't send a browser User-Agent and an Origin. */
export const FRIEND_THROTTLE_MSG =
  "Beli is temporarily limiting reads of other people's lists (it does this after heavy use; it usually clears within 30 minutes). Your own data and reservations still work. Try the friend tools again later.";

/** Per-request cutoff. Override with BELI_REQUEST_TIMEOUT_MS. */
const REQUEST_TIMEOUT_MS = Number(process.env.BELI_REQUEST_TIMEOUT_MS ?? 20_000);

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
  /** Until when Beli is throttling reads of other people's lists (see raw()). */
  private friendReadsBlockedUntil = 0;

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
    const prev = this.session;
    this.session = {
      access: data.access,
      refresh: data.refresh,
      userId,
      savedAt: new Date().toISOString(),
      identifier: id,
      ...(prev?.lastAutoLogin ? { lastAutoLogin: prev.lastAutoLogin } : {}),
    };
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

    // Opt-in fallback: a password remembered in the OS keychain at `beli-mcp login`.
    const relogged = await this.autoLogin();
    if (relogged) return relogged;

    throw new NotLoggedInError(s ? "your saved session expired" : "no saved session");
  }

  /**
   * Log in again with the keychain password, if one was remembered. Rate-limited to once an hour and
   * recorded in the session file, so a wrong password or a Beli outage can't turn into repeated logins.
   */
  private async autoLogin(): Promise<Session | null> {
    const s = this.session;
    if (!s?.identifier) return null;
    const last = s.lastAutoLogin ? Date.parse(s.lastAutoLogin) : 0;
    if (Date.now() - last < AUTO_LOGIN_COOLDOWN_MS) return null;
    const password = await loadPassword(s.identifier);
    if (!password) return null;
    s.lastAutoLogin = new Date().toISOString();
    await saveSession(s);
    try {
      return await this.login(s.identifier, password);
    } catch {
      return null;
    }
  }

  /** Renew now with the remembered password (the `beli-mcp refresh` command). Ignores the cooldown. */
  async renewWithKeychain(): Promise<Session> {
    if (!this.loaded) {
      this.session = await loadSession();
      this.loaded = true;
    }
    const s = this.session;
    if (!s?.identifier) throw new NotLoggedInError("no remembered login: run `beli-mcp login` and choose to remember it");
    const password = await loadPassword(s.identifier);
    if (!password) throw new NotLoggedInError("no password in the keychain: run `beli-mcp login` and choose to remember it");
    return this.login(s.identifier, password);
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

    // Reads of someone else's list. Beli throttles these after heavy use: it stalls ~10 s, then answers an
    // empty 405, for half an hour or so. Once that's seen, fail fast instead of stalling on every friend.
    const otherUser =
      method === "GET" &&
      (path === "/api/get-ranking/" || path === "/api/get-bookmark/") &&
      opts.query?.user !== undefined &&
      opts.query.user !== this.session?.userId;
    if (otherUser && Date.now() < this.friendReadsBlockedUntil) throw new BeliError(FRIEND_THROTTLE_MSG, 405);

    const auth = opts.auth !== false;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = auth ? (await this.ensureToken()).access : undefined;
      const startedAt = Date.now();
      const res = await this.schedule(() =>
        fetch(url, {
          method,
          // A stalled connection must not hang a tool forever. Beli answers in well under a second normally.
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Accept: "application/json",
            "User-Agent": this.userAgent,
            Origin: "capacitor://localhost",
            Referer: "capacitor://localhost/",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            // A FormData body sets its own multipart Content-Type with the boundary.
            ...(opts.body !== undefined && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
          },
          body:
            opts.body === undefined ? undefined : opts.body instanceof FormData ? opts.body : JSON.stringify(opts.body),
        }).catch((e: unknown) => {
          if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
            throw new BeliError(`Beli ${method} ${path} did not answer within ${REQUEST_TIMEOUT_MS / 1000}s; Beli may be having trouble, try again shortly.`);
          }
          throw e;
        }),
      );

      if (res.status === 401 && auth && !refreshed && this.session) {
        // Access token rejected early; force a refresh and retry once.
        this.session.access = "";
        refreshed = true;
        continue;
      }
      // A stray 405 on a read is retried once, but only if it came back fast: Beli also answers 405 after
      // stalling ~10 s when it is struggling, and retrying those just multiplies the wait.
      const fast405 = res.status === 405 && method === "GET" && attempt < 1 && Date.now() - startedAt < 5000;
      if (((res.status === 429 || res.status === 503) && attempt < 3) || fast405) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(Math.min(15_000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt));
        continue;
      }

      if (otherUser && res.status === 405 && Date.now() - startedAt >= 5000) {
        this.friendReadsBlockedUntil = Date.now() + 5 * 60_000;
        throw new BeliError(FRIEND_THROTTLE_MSG, 405);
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
  // ---------- reservations ----------

  /** Bookable tables at one place on a date: one entry per slot and dining area. */
  async reservationSlots(businessId: number, date: string, partySize: number): Promise<ReservationSlot[]> {
    const data = (await this.get("/api/business-res-availability/", {
      business: businessId,
      date,
      table_size: partySize,
    })) as { results?: { timeslots?: ReservationSlot[] } } | null;
    return data?.results?.timeslots ?? [];
  }

  /** Bookable tables near a time at several places at once (Beli checks them in parallel on its side). */
  async reservationSlotsMany(
    businessIds: number[],
    date: string,
    partySize: number,
    time: string,
  ): Promise<{ byBusiness: Map<number, { slots: ReservationSlot[]; empty?: string }>; platforms: Record<string, string> }> {
    const data = (await this.raw("api", "POST", "/api/businesses-res-availability/", {
      body: { business_ids: businessIds, date, table_size: partySize, time, use_now: false },
    })) as {
      all_results?: Record<string, { timeslots?: ReservationSlot[]; empty_state_text?: string }>;
      reservation_platforms?: Record<string, { name?: string }>;
    } | null;
    const byBusiness = new Map<number, { slots: ReservationSlot[]; empty?: string }>();
    for (const [key, v] of Object.entries(data?.all_results ?? {})) {
      const id = Number(key.split("_")[0]);
      if (Number.isFinite(id)) byBusiness.set(id, { slots: v.timeslots ?? [], empty: v.empty_state_text || undefined });
    }
    const platforms: Record<string, string> = {};
    for (const [id, p] of Object.entries(data?.reservation_platforms ?? {})) if (p?.name) platforms[id] = p.name;
    return { byBusiness, platforms };
  }

  /** When a place releases new reservations, or null if Beli doesn't track it (most places). */
  async reservationRelease(businessId: number): Promise<ReleaseRule | null> {
    const data = (await this.get("/api/reservation-release-time/", { business: businessId })) as { results?: ReleaseRule | Record<string, never> } | null;
    const r = data?.results as ReleaseRule | undefined;
    return r && typeof r.number === "number" && r.unit && r.time ? r : null;
  }

  /** Reservations you booked through Beli. */
  async bookedReservations(upcomingOnly = true): Promise<{ upcoming: unknown[]; past: unknown[] }> {
    const me = await this.userId();
    const data = (await this.get("/api/business-res-booked-list/", {
      user: me,
      ...(upcomingOnly ? { upcoming_only: "true" } : {}),
    })) as { upcoming?: unknown[] | null; past?: unknown[] | null } | null;
    return { upcoming: data?.upcoming ?? [], past: data?.past ?? [] };
  }

  /** Shared reservations you claimed, and ones you posted for others. */
  async reservationPostings(kind: "claimed" | "shared"): Promise<ReservationPosting[]> {
    const me = await this.userId();
    const query = kind === "claimed" ? { claimed_by: me, status: "CLAIMED" } : { user: me, include_canceled: "true" };
    const data = (await this.get("/api/reservation-posting/", query)) as { results?: ReservationPosting[] } | null;
    return data?.results ?? [];
  }

  /** Reservations other members shared that you can claim right now. */
  async claimableReservations(): Promise<ReservationPosting[]> {
    const me = await this.userId();
    const data = (await this.get(`/api/available-reservations/${me}/`)) as { results?: ReservationPosting[] } | null;
    return data?.results ?? [];
  }

  /** Shared reservations members claimed today: a live feed of what's being snapped up. */
  async reservationsClaimedToday(): Promise<ReservationPosting[]> {
    const me = await this.userId();
    const data = (await this.get("/api/reservations-claimed-today/", { user: me })) as { results?: ReservationPosting[] } | null;
    return data?.results ?? [];
  }

  /** Your reservation-sharing priority level and referral credits. */
  async reservationPriority(): Promise<Record<string, unknown>> {
    const me = await this.userId();
    return ((await this.get("/api/res-priority-data/", { user: me })) as Record<string, unknown> | null) ?? {};
  }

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

  /**
   * Rank a place the way the app does: add-ranking, then process-add-ranking for side
   * effects (non-fatal). `value` is the sentiment seed; Beli computes the 0-10 score.
   */
  async addRanking(args: {
    businessId: number;
    category?: string;
    sentiment: Sentiment;
    visitDate?: string;
    taggedUsers?: string[];
  }): Promise<AddRankingResult> {
    const now = new Date();
    const visitDate = args.visitDate ?? localDate(now);
    const body = {
      category: args.category ?? "RES",
      user_id: await this.userId(),
      business_id: args.businessId,
      value: SENTIMENT_VALUE[args.sentiment],
      tagged_users: args.taggedUsers ?? [],
      local_datetime: now.toISOString(),
      utc_offset: now.getTimezoneOffset(),
      visit_dates: [visitDate],
      visit_date_on_rank: visitDate,
      rank_button_source: null,
      overall_rank_count: 1,
      ...RANKING_FLAGS,
    };
    const res = (await this.raw("api", "POST", "/api/add-ranking/", { query: { playlists_v2: "true" }, body })) as AddRankingResult;
    await this.raw("api", "POST", "/api/process-add-ranking/", { body }).catch(() => null);
    return res;
  }

  /** Soft-delete one of your rankings (the app sends a PUT with an empty body). */
  async deleteRanking(rankingId: number): Promise<unknown> {
    return this.raw("api", "PUT", `/api/delete-ranking/${await this.userId()}/${rankingId}/`, { body: {} });
  }

  /** Set the written note ("review text") on a place you've ranked. */
  async setNote(businessId: number, text: string): Promise<unknown> {
    return this.raw("api", "POST", "/api/data-user-business-text-new/", {
      body: { user: await this.userId(), business: businessId, field_name: "NOTES", value: text },
    });
  }

  /** The follow edge from you to someone, if one exists. */
  async followEdge(followed: string): Promise<{ id: number; status?: string } | null> {
    const rows = listOf<{ id: number; status?: string }>(
      await this.raw("api", "GET", "/api/follow/", { query: { follower: await this.userId(), followed }, cache: false }),
    );
    return rows.find((r) => r.status !== "INACTIVE") ?? null;
  }

  async follow(followed: string): Promise<unknown> {
    return this.raw("api", "POST", "/api/follow/", { body: { follower: await this.userId(), followed } });
  }

  async unfollow(edgeId: number): Promise<unknown> {
    return this.raw("api", "PUT", `/api/follow/${edgeId}/`, { body: { unfollow_dt: new Date().toISOString() } });
  }

  /** Your photos at a place (or someone else's with `user`). */
  async photos(businessId: number, user?: string): Promise<PhotoRecord[]> {
    return listOf<PhotoRecord>(
      await this.raw("api", "GET", "/api/user-business-photo/", {
        query: { user: user ?? (await this.userId()), business: businessId },
        cache: false,
      }),
    );
  }

  /** Upload a photo for a place (multipart, as the app does). Returns the new photo id. */
  async uploadPhoto(args: {
    businessId: number;
    image: Uint8Array;
    filename: string;
    mime: string;
    caption?: string;
    favoriteDish?: boolean;
    order?: number;
  }): Promise<{ id: number }> {
    const fd = new FormData();
    fd.set("image", new Blob([new Uint8Array(args.image)], { type: args.mime }), args.filename);
    fd.set("business", String(args.businessId));
    fd.set("user", await this.userId());
    fd.set("description", args.caption ?? "");
    fd.set("order", String(args.order ?? 0));
    fd.set("favorite_dish", args.favoriteDish ? "true" : "false");
    return (await this.raw("api", "POST", "/api/user-business-photo/", { body: fd })) as { id: number };
  }

  /** Soft-delete a photo (status DELETED), as the app does. */
  async deletePhoto(photoId: number): Promise<unknown> {
    return this.raw("api", "PUT", `/api/user-business-photo/${photoId}/`, { body: { status: "DELETED" } });
  }

  async removeWantToTry(businessId: number, category = "RES"): Promise<unknown> {
    return this.raw("api", "PUT", "/api/remove-bookmark/", {
      query: { supports_guide_item_cleanup: "true" },
      body: { user_id: await this.userId(), business_id: businessId, category, display: true },
    });
  }
}

/** The app's three-way verdict on a visit, and the seed value it sends for each. */
export type Sentiment = "liked" | "fine" | "disliked";
export const SENTIMENT_VALUE: Record<Sentiment, number> = { liked: 2.5, fine: 1.5, disliked: 0.5 };

/** Constant capability flags the app sends with every ranking. */
const RANKING_FLAGS = {
  version_supports_multi_category: true,
  has_access_multi_category: false,
  has_new_challenge_share_page: true,
  has_new_streak_share_page: true,
  has_non_challenge_annual_milestones: true,
  has_new_milestone_share_page: true,
  supports_featured_list_challenges: true,
  supports_process_ranking_share_profile: true,
};

/** YYYY-MM-DD in the machine's local time zone. */
const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export type AddRankingResult = {
  results?: { id: number; business?: Business; score?: number | null; visit_dates?: string[] };
  score?: number | null;
  feed_item_id?: number | null;
  [k: string]: unknown;
};

export type PhotoRecord = {
  id: number;
  image?: string | null;
  description?: string | null;
  favorite_dish?: boolean | string;
  status?: string;
  created_dt?: string;
  [k: string]: unknown;
};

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

export type ReservationSlot = {
  platform_name?: string;
  time_display?: string;
  real_datetime_of_slot?: string;
  num_persons?: number;
  table_type_pill?: string | null;
  dining_area_name?: string;
  environment?: string;
  requires_credit_card?: boolean;
  credit_card_hold_required?: boolean;
  payment_rule?: string;
  has_experiences?: boolean;
  booking_url?: string;
  booking_restref_url?: string;
  venue_name?: string;
  book_page_sections?: { title?: string; body?: string }[];
  cancellation_policy?: { type?: string } | null;
};

export type ReservationPosting = {
  id: number;
  business?: { id?: number; name?: string; neighborhood?: string; city?: string } | null;
  datetime?: string;
  tz?: string;
  num_persons?: number;
  table_type?: string | null;
  status?: string;
  reservation_date?: string;
  reservation_time?: string;
};

export type ReleaseRule = {
  unit: string; // "days" seen live; "weeks" and "months" handled too
  number: number;
  time: string; // "09:00:00", local to `timezone`
  timezone?: string; // e.g. "US/Eastern"
  platform?: string;
  plain_text?: string;
  subtract_day?: boolean;
  business?: { id?: number; name?: string } | null;
};
