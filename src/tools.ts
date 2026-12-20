import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const IMAGE_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".heic": "image/heic",
  ".webp": "image/webp",
};
import { BeliClient, FRIEND_THROTTLE_MSG, type Business, type RankingRow, type ReleaseRule, type ReservationPosting, type ReservationSlot } from "./client.js";
import {
  displayName,
  matchesFilter,
  roundScore,
  slimBookmark,
  slimBusiness,
  slimPrediction,
  slimRanking,
  slimUser,
  trim,
  type PlaceFilter,
} from "./format.js";
import { aggregate, eachSettled, pearson, resolveUser } from "./social.js";

// ---------- shared input pieces ----------

const category = z
  .string()
  .default("RES")
  .describe(
    "Beli list category code. RES = restaurants (default). Others seen in the app: BAR, COFFEE, BAKERY, DESSERT (sometimes DES), OTHER.",
  );
const userRef = z
  .string()
  .optional()
  .describe('Whose data: omit or "me" for yourself, or a friend\'s username, name or user id.');
const filters = {
  city: z.string().optional().describe('Only places whose city/borough/neighborhood contains this, e.g. "New York" or "Brooklyn".'),
  area: z.string().optional().describe('Neighborhood filter, e.g. "West Village".'),
  cuisine: z.string().optional().describe('Only places with a cuisine containing this, e.g. "Thai".'),
};
const limit = (d: number) => z.number().int().min(1).max(500).default(d).describe("Max results.");

type Content = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): Content => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 1) }],
});

function wrap<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<Content> => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  };
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;

export const writesEnabled = () => /^(1|true|yes)$/i.test(process.env.BELI_ALLOW_WRITES ?? "");

// ---------- reservation helpers ----------

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date as YYYY-MM-DD, e.g. "2026-12-27".');
const TIME = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/);
const PARTY = z.number().int().min(1).max(20).default(2).describe("Party size.");

/** Reject dates in the past (in local time) with a clear message. */
function checkDate(date: string): void {
  const today = new Date();
  const local = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  if (date < local) throw new Error(`${date} is in the past; give today (${local}) or a later date.`);
}

const stripHtml = (s: string): string =>
  s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const PLATFORM: Record<string, string> = { OPENTABLE: "OpenTable", RESY: "Resy", SEVENROOMS: "SevenRooms", TOCK: "Tock", YELP: "Yelp" };
const platformName = (p?: string): string | undefined => (p ? (PLATFORM[p.toUpperCase()] ?? p) : undefined);

/** "2026-12-27 19:15:00" -> minutes since midnight. */
const slotMinutes = (s: ReservationSlot): number => {
  const m = /(\d{2}):(\d{2})/.exec(s.real_datetime_of_slot?.split(" ")[1] ?? s.real_datetime_of_slot ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const hhmm = (t: string): number => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};

/** One line per time, merging dining areas, so 70 raw slots read as a short list. */
function groupSlots(slots: ReservationSlot[]) {
  const byTime = new Map<string, ReservationSlot[]>();
  for (const s of [...slots].sort((a, b) => slotMinutes(a) - slotMinutes(b))) {
    const key = s.real_datetime_of_slot ?? s.time_display ?? "?";
    byTime.set(key, [...(byTime.get(key) ?? []), s]);
  }
  return [...byTime.values()].map((group) => {
    const first = group[0];
    const seating = [...new Set(group.map((s) => s.dining_area_name || s.table_type_pill || s.environment).filter(Boolean))];
    const link = group.find((s) => s.booking_url)?.booking_url;
    return {
      time: (first.time_display ?? "").toUpperCase().replace(/\s+/g, " "),
      ...(seating.length ? { seating } : {}),
      ...(link ? { booking_link: link } : {}),
    };
  });
}

/** What booking a place involves, from its slots (same for every slot in practice). */
function bookingTerms(slots: ReservationSlot[]) {
  const s = slots[0];
  if (!s) return {};
  const policy = (s.book_page_sections ?? [])
    .filter((x) => /cancel|no.?show|deposit|payment/i.test(`${x.title} ${x.body}`))
    .map((x) => stripHtml(x.body ?? ""))
    .filter(Boolean)
    .map((t) => (t.length > 400 ? `${t.slice(0, 400)}…` : t));
  return {
    platform: platformName(s.platform_name),
    credit_card_required: Boolean(s.requires_credit_card || s.credit_card_hold_required),
    ...(policy.length ? { cancellation_policy: policy.join(" ") } : {}),
    ...(s.has_experiences ? { has_set_menus_or_experiences: true } : {}),
  };
}

const HOW_TO_BOOK =
  "Open booking_link to finish on the restaurant's booking site, or book the same table in the Beli app. This server does not place bookings: every table needs a credit card or deposit, which only you should enter.";

/** The UTC instant of a wall-clock time in an IANA zone (handles DST by iterating on the offset). */
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let t = guess;
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(t))
        .map((p) => [p.type, p.value]),
    );
    const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    t += guess - shown;
  }
  return new Date(t);
}

/** When the tables for `date` (YYYY-MM-DD) are released under a rule. */
function releaseFor(rule: ReleaseRule, date: string) {
  const [y, mo, d] = date.split("-").map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  const n = rule.number;
  if (/week/i.test(rule.unit)) day.setUTCDate(day.getUTCDate() - 7 * n);
  else if (/month/i.test(rule.unit)) day.setUTCMonth(day.getUTCMonth() - n);
  else day.setUTCDate(day.getUTCDate() - n);
  if (rule.subtract_day) day.setUTCDate(day.getUTCDate() - 1);
  const [h, mi] = rule.time.split(":").map(Number);
  const tz = rule.timezone || "America/New_York";
  const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi, tz);
  const local = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
  return { at, local, tz };
}

function slimPosting(p: ReservationPosting) {
  return {
    reservation_id: p.id,
    place: p.business?.name,
    business_id: p.business?.id,
    ...(p.business?.neighborhood ? { area: p.business.neighborhood } : {}),
    when: [p.reservation_date, p.reservation_time].filter(Boolean).join(" ") || p.datetime,
    party_size: p.num_persons,
    ...(p.table_type ? { seating: p.table_type } : {}),
    ...(p.status ? { status: p.status } : {}),
  };
}

// ---------- registration ----------

export function registerTools(server: McpServer, beli: BeliClient): string[] {
  const names: string[] = [];
  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
    annotations: Record<string, boolean> = READ,
  ) => {
    names.push(name);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    server.registerTool(name, { description, inputSchema, annotations }, wrap(fn) as any);
  };

  const pf = (a: { city?: string; area?: string; cuisine?: string }): PlaceFilter => ({
    city: a.city,
    area: a.area,
    cuisine: a.cuisine,
  });

  /** Turn a business_id, or a name (+ city) search, into a Beli business id. */
  const resolvePlace = async (a: { business_id?: number; name?: string; city?: string }) => {
    if (a.business_id !== undefined) return { id: a.business_id, business: null as Business | null, note: undefined as string | undefined };
    if (!a.name) throw new Error("Give business_id or name.");
    const hits = await beli.searchPlaces(a.name, a.city);
    const top = hits[0];
    if (!top) throw new Error(`No place found for "${a.name}".`);
    let id: number | undefined;
    let business: Business | null = null;
    if (typeof top.business === "number") id = top.business;
    else {
      business = await beli.businessByPlaceId(top.place_id);
      id = business?.id;
    }
    if (id === undefined) throw new Error(`Found "${slimPrediction(top).name}" but Beli has no business id for it.`);
    const note =
      hits.length > 1
        ? `Matched "${slimPrediction(top).name}" (${slimPrediction(top).address ?? ""}); other matches exist, pass business_id to be exact.`
        : undefined;
    return { id, business, note };
  };
  const placeRef = {
    business_id: z.number().int().optional().describe("Beli business id (from search_places or any list)."),
    name: z.string().optional().describe("Or a place name to search for."),
    city: z.string().optional().describe("City to help the name search."),
  };

  /** Business ids on my Been list and Want to Try list for a category. */
  const myStatus = async (cat: string) => {
    const me = await beli.userId();
    const [been, wtt] = await Promise.all([beli.rankings(me, cat), beli.wantToTry(me, cat)]);
    return {
      been: new Map(been.map((r) => [r.business.id, r] as const)),
      wtt: new Set(wtt.map((b) => b.business.id)),
    };
  };

  // ---------- account ----------

  tool("whoami", "Show the Beli account this server is logged in as, with list sizes.", {}, async () => {
    const me = await beli.me();
    const [been, wtt] = await Promise.all([beli.rankings(me.id, "RES"), beli.wantToTry(me.id, "RES")]);
    return {
      ...slimUser(me),
      home_city: me.home_city,
      restaurants_ranked: been.length,
      restaurants_want_to_try: wtt.length,
    };
  });

  // ---------- your lists (or a friend's) ----------

  tool(
    "get_rankings",
    "A ranked Been list with Beli scores (0-10): yours by default, or a friend's. Filter by city, neighborhood, cuisine or minimum score.",
    {
      user: userRef,
      category,
      ...filters,
      min_score: z.number().min(0).max(10).optional().describe("Only places scored at least this."),
      sort: z.enum(["score", "recent"]).default("score").describe("Sort by score (default) or most recent visit."),
      limit: limit(50),
    },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      const rows = (await beli.rankings(u.id, a.category)).filter(
        (r) => matchesFilter(r.business, pf(a)) && (a.min_score === undefined || (r.score ?? 0) >= a.min_score),
      );
      rows.sort((x, y) =>
        a.sort === "recent"
          ? String(y.latest_visit_date ?? "").localeCompare(String(x.latest_visit_date ?? ""))
          : (y.score ?? 0) - (x.score ?? 0),
      );
      return { user: u.name, category: a.category, total_matching: rows.length, places: rows.slice(0, a.limit).map(slimRanking) };
    },
  );

  tool(
    "get_want_to_try",
    "A Want to Try (bookmarked) list: yours by default, or a friend's. Filter by city, neighborhood or cuisine.",
    { user: userRef, category, ...filters, limit: limit(100) },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      const rows = (await beli.wantToTry(u.id, a.category)).filter((b) => matchesFilter(b.business, pf(a)));
      return { user: u.name, category: a.category, total_matching: rows.length, places: rows.slice(0, a.limit).map(slimBookmark) };
    },
  );

  tool(
    "get_taste_stats",
    "Someone's average Beli score broken down by city, country and cuisine (yours by default).",
    { user: userRef },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      return { user: u.name, stats: trim(await beli.scoreAverages(u.id), 40) };
    },
  );

  // ---------- discovery ----------

  tool(
    "search_places",
    "Search Beli for restaurants/bars/cafes by name. Returns business_id when Beli already knows the place (use it with place_info or add_want_to_try) and always a Google place_id.",
    {
      query: z.string().min(1),
      city: z.string().optional().describe('Bias results to a city, e.g. "New York, NY".'),
      coords: z.string().optional().describe('Bias to a location: "lat,lng".'),
      limit: limit(10),
    },
    async (a) => (await beli.searchPlaces(a.query, a.city, a.coords)).slice(0, a.limit).map(slimPrediction),
  );

  tool(
    "place_info",
    "Everything about one place from your point of view: details, whether you've been (and your score) or bookmarked it, Beli's predicted score for you, and which friends have been or want to go.",
    { ...placeRef, category },
    async (a) => {
      const resolved = await resolvePlace(a);
      let business = resolved.business;
      const note = resolved.note;
      const bid = resolved.id;
      const status = await myStatus(a.category);
      const mine = status.been.get(bid);
      if (!business) business = mine?.business ?? (await beli.businessById(bid).catch(() => null));

      const extra = async (f: () => Promise<unknown>) => {
        try {
          return trim(await f(), 30);
        } catch (e) {
          return `unavailable (${e instanceof Error ? e.message.slice(0, 80) : "error"})`;
        }
      };
      return {
        ...(note ? { note } : {}),
        place: business ? { ...slimBusiness(business), website: business.website, phone: business.phone_number } : { business_id: bid },
        you: mine
          ? { been: true, your_score: roundScore(mine.score), visits: (mine.visit_dates ?? []).filter(Boolean).length }
          : { been: false, on_want_to_try: status.wtt.has(bid) },
        beli_predicted_score_for_you: mine ? undefined : await extra(() => beli.recScore(bid, a.category)),
        friends_summary: await extra(() => beli.businessFriendText(bid)),
        friends_who_want_to_go: await extra(() => beli.friendsBookmarked(bid)),
      };
    },
  );

  tool(
    "get_trending",
    "Places trending on Beli for you right now. Optional city/cuisine filter.",
    { ...filters, limit: limit(25) },
    async (a) => {
      const data = await beli.trending();
      const list = (Array.isArray(data) ? data : ((data as { results?: unknown[] })?.results ?? [])) as Business[];
      return list
        .filter((b) => b && typeof b.id === "number")
        .filter((b) => matchesFilter(b, pf(a)))
        .slice(0, a.limit)
        .map(slimBusiness);
    },
  );

  tool(
    "get_feed",
    "Your Beli newsfeed: recent rankings and activity from people you follow.",
    { limit: limit(30) },
    async (a) => {
      const data = (await beli.feed()) as { results?: Record<string, unknown>[] } | Record<string, unknown>[] | null;
      const items = (Array.isArray(data) ? data : (data?.results ?? [])) as Record<string, unknown>[];
      return items.slice(0, a.limit).map((it) => {
        const biz = it.business_full as Business | undefined;
        return {
          when: it.sent_dt,
          type: it.event_type,
          title: it.title,
          text: it.body,
          ...(biz ? { place: slimBusiness(biz) } : {}),
          ...(typeof it.score === "number" ? { score: roundScore(it.score) } : {}),
          ...(Array.isArray(it.other) && it.other.length ? { grouped_items: it.other.length } : {}),
        };
      });
    },
  );

  // ---------- people ----------

  tool("find_people", "Search Beli users by name or username.", { query: z.string().min(1), limit: limit(15) }, async (a) =>
    (await beli.searchUsers(a.query)).slice(0, a.limit).map(slimUser),
  );

  tool(
    "get_following",
    "People someone follows on Beli (yours by default). Optional name filter.",
    { user: userRef, name: z.string().optional(), limit: limit(200) },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      const n = a.name?.toLowerCase();
      const list = (await beli.following(u.id)).filter(
        (x) => !n || x.username?.toLowerCase().includes(n) || x.full_name?.toLowerCase().includes(n),
      );
      return { user: u.name, count: list.length, people: list.slice(0, a.limit).map(slimUser) };
    },
  );

  tool(
    "get_followers",
    "People who follow someone on Beli (yours by default).",
    { user: userRef, limit: limit(200) },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      const list = await beli.followers(u.id);
      return { user: u.name, count: list.length, people: list.slice(0, a.limit).map(slimUser) };
    },
  );

  tool(
    "compare_taste",
    "Compare your taste with a friend: Beli's taste-match data, how closely your scores agree on places you've both been, your biggest disagreements, and each person's favourites the other hasn't tried.",
    { user: z.string().describe("Friend's username, name or user id."), category, ...filters, limit: limit(10) },
    async (a) => {
      const me = await beli.userId();
      const them = await resolveUser(beli, a.user);
      const [mine, theirs] = await Promise.all([beli.rankings(me, a.category), beli.rankings(them.id, a.category)]);
      const mineById = new Map(mine.map((r) => [r.business.id, r]));
      const theirsById = new Map(theirs.map((r) => [r.business.id, r]));
      const shared = mine
        .filter((r) => theirsById.has(r.business.id) && typeof r.score === "number" && typeof theirsById.get(r.business.id)!.score === "number")
        .map((r) => ({ r, you: r.score!, them: theirsById.get(r.business.id)!.score! }));
      const pairs = shared.map((s) => [s.you, s.them] as [number, number]);
      const mad = pairs.length ? pairs.reduce((s, [x, y]) => s + Math.abs(x - y), 0) / pairs.length : null;
      const f = pf(a);
      const top = (rows: RankingRow[], other: Map<number, RankingRow>) =>
        rows
          .filter((r) => !other.has(r.business.id) && matchesFilter(r.business, f))
          .sort((x, y) => (y.score ?? 0) - (x.score ?? 0))
          .slice(0, a.limit)
          .map(slimRanking);

      let beliMatch: unknown;
      try {
        beliMatch = trim(await beli.tasteMatch(them.id), 20);
      } catch (e) {
        beliMatch = `unavailable (${e instanceof Error ? e.message.slice(0, 80) : "error"})`;
      }
      return {
        friend: them.name,
        beli_taste_match: beliMatch,
        places_both_ranked: shared.length,
        score_correlation: pearson(pairs),
        avg_score_gap: mad === null ? null : Math.round(mad * 100) / 100,
        biggest_disagreements: shared
          .sort((x, y) => Math.abs(y.you - y.them) - Math.abs(x.you - x.them))
          .slice(0, 5)
          .map((s) => ({ ...slimBusiness(s.r.business), you: roundScore(s.you), them: roundScore(s.them) })),
        their_favourites_you_havent_tried: top(theirs, mineById),
        your_favourites_they_havent_tried: top(mine, theirsById),
      };
    },
  );

  tool(
    "mutual_want_to_try",
    "Places that both you and a friend have on Want to Try: easy picks for eating together.",
    { user: z.string().describe("Friend's username, name or user id."), category, ...filters, limit: limit(50) },
    async (a) => {
      const me = await beli.userId();
      const them = await resolveUser(beli, a.user);
      const [mine, theirs] = await Promise.all([beli.wantToTry(me, a.category), beli.wantToTry(them.id, a.category)]);
      const theirIds = new Set(theirs.map((b) => b.business.id));
      const both = mine.filter((b) => theirIds.has(b.business.id) && matchesFilter(b.business, pf(a)));
      return { friend: them.name, count: both.length, places: both.slice(0, a.limit).map((b) => slimBusiness(b.business)) };
    },
  );

  // ---------- recommendations ----------

  tool(
    "friends_top_picks",
    "Recommendations from your friends: places the people you follow score highly, ranked by how many friends love them, excluding places you've already been (unless include_been). Marks places already on your Want to Try. Reads each friend's list, so it takes ~1s per friend.",
    {
      category,
      ...filters,
      min_score: z.number().min(0).max(10).default(8).describe("A friend 'loves' a place at or above this score (default 8)."),
      friends: z.array(z.string()).optional().describe("Only these friends (usernames/names). Default: people you follow."),
      max_friends: z.number().int().min(1).max(100).default(25).describe("Cap on friends read when using everyone you follow."),
      include_been: z.boolean().default(false),
      limit: limit(20),
    },
    async (a) => {
      const me = await beli.userId();
      const people = a.friends?.length
        ? await Promise.all(a.friends.map((f) => resolveUser(beli, f)))
        : (await beli.following(me)).map((u) => ({ id: u.id, name: displayName(u), isMe: false }));
      const chosen = people.filter((p) => !p.isMe).slice(0, a.max_friends);
      const status = await myStatus(a.category);
      const { ok: lists, failed } = await eachSettled(chosen, (p) => beli.rankings(p.id, a.category));
      if (!lists.length && failed.some((x) => x.error === FRIEND_THROTTLE_MSG)) throw new Error(FRIEND_THROTTLE_MSG);
      const table = aggregate(lists.map((l) => ({ name: l.item.name, rows: l.value })));
      const f = pf(a);
      const picks = [...table.values()]
        .filter((p) => matchesFilter(p.business, f))
        .filter((p) => a.include_been || !status.been.has(p.business.id))
        .map((p) => {
          const lovers = p.fans.filter((x) => x.score >= a.min_score).sort((x, y) => y.score - x.score);
          const avg = p.fans.reduce((s, x) => s + x.score, 0) / p.fans.length;
          return { p, lovers, avg };
        })
        .filter((x) => x.lovers.length > 0)
        .sort((x, y) => y.lovers.length - x.lovers.length || y.avg - x.avg)
        .slice(0, a.limit)
        .map(({ p, lovers, avg }) => ({
          ...slimBusiness(p.business),
          friends_who_love_it: lovers.map((l) => `${l.name} (${roundScore(l.score)})`),
          avg_friend_score: roundScore(avg),
          friends_ranked: p.fans.length,
          ...(status.wtt.has(p.business.id) ? { on_your_want_to_try: true } : {}),
          ...(status.been.has(p.business.id) ? { your_score: roundScore(status.been.get(p.business.id)!.score) } : {}),
        }));
      const followingCount = a.friends?.length ? undefined : people.length;
      return {
        friends_read: lists.length,
        ...(followingCount !== undefined && followingCount > chosen.length
          ? { note: `Read ${chosen.length} of the ${followingCount} people you follow; raise max_friends or name specific friends to widen it.` }
          : {}),
        ...(failed.length ? { skipped: failed.map((x) => `${x.item.name}: ${x.error.slice(0, 80)}`) } : {}),
        picks,
      };
    },
  );

  tool(
    "plan_group_meal",
    "Pick a place for you and some friends. Ranks places on anyone's Want to Try list by how many of the group want to go, then adds 'safe bets' someone in the group scored highly that the others haven't been to. Skips places everyone has been.",
    {
      friends: z.array(z.string()).min(1).describe("Friends joining you (usernames, names or ids)."),
      category,
      ...filters,
      min_score: z.number().min(0).max(10).default(8).describe("Score that makes a place a 'safe bet' (default 8)."),
      limit: limit(15),
    },
    async (a) => {
      const me = await beli.userId();
      const group = [{ id: me, name: "you", isMe: true }, ...(await Promise.all(a.friends.map((f) => resolveUser(beli, f))))].filter(
        (p, i, arr) => arr.findIndex((q) => q.id === p.id) === i,
      );
      const f = pf(a);
      const wants = new Map<number, { business: Business; who: string[] }>();
      const been = new Map<number, { business: Business; who: { name: string; score: number | null }[] }>();
      const failed: string[] = [];
      for (const p of group) {
        try {
          for (const b of await beli.wantToTry(p.id, a.category)) {
            const e = wants.get(b.business.id) ?? { business: b.business, who: [] };
            e.who.push(p.name);
            wants.set(b.business.id, e);
          }
          for (const r of await beli.rankings(p.id, a.category)) {
            const e = been.get(r.business.id) ?? { business: r.business, who: [] };
            e.who.push({ name: p.name, score: roundScore(r.score) });
            been.set(r.business.id, e);
          }
        } catch (e) {
          if (e instanceof Error && e.message === FRIEND_THROTTLE_MSG) throw e;
          failed.push(`${p.name}: ${e instanceof Error ? e.message.slice(0, 80) : e}`);
        }
      }
      const everyoneBeen = (id: number) => (been.get(id)?.who.length ?? 0) >= group.length;
      const describe = (business: Business) => {
        const b = been.get(business.id);
        return {
          ...slimBusiness(business),
          want_to_go: wants.get(business.id)?.who ?? [],
          already_been: b?.who.map((w) => `${w.name}${w.score !== null ? ` (${w.score})` : ""}`) ?? [],
        };
      };
      const wishlist = [...wants.values()]
        .filter((w) => matchesFilter(w.business, f) && !everyoneBeen(w.business.id))
        .sort((x, y) => {
          const bx = been.get(x.business.id)?.who ?? [];
          const by = been.get(y.business.id)?.who ?? [];
          const avg = (l: { score: number | null }[]) => (l.length ? l.reduce((s, w) => s + (w.score ?? 0), 0) / l.length : 0);
          return y.who.length - x.who.length || avg(by) - avg(bx);
        })
        .slice(0, a.limit)
        .map((w) => describe(w.business));
      const safeBets = [...been.values()]
        .filter((b) => matchesFilter(b.business, f) && !wants.has(b.business.id))
        .filter((b) => b.who.length < group.length && b.who.some((w) => (w.score ?? 0) >= a.min_score))
        .sort((x, y) => Math.max(...y.who.map((w) => w.score ?? 0)) - Math.max(...x.who.map((w) => w.score ?? 0)))
        .slice(0, a.limit)
        .map((b) => describe(b.business));
      return {
        group: group.map((g) => g.name),
        ...(failed.length ? { skipped: failed } : {}),
        shared_wishlist: wishlist,
        safe_bets: safeBets,
      };
    },
  );

  // ---------- cities, cuisines and curated lists ----------

  tool(
    "list_cities",
    "Cities on Beli. With no query, Beli's headline cities (most active first). With a query, searches every city Beli knows, e.g. \"Portland\" or \"Tokyo\". Use the exact \"City, ST\" form with popular_in_city.",
    { query: z.string().optional().describe("Part of a city name."), limit: limit(25) },
    async (a) => {
      if (!a.query) return { top_cities: (await beli.topCities()).slice(0, a.limit) };
      const q = a.query.toLowerCase();
      const hits = (await beli.allCities()).filter((c) => c.toLowerCase().includes(q));
      return { query: a.query, total_matching: hits.length, cities: hits.slice(0, a.limit) };
    },
  );

  tool(
    "list_cuisines",
    "Every cuisine label Beli uses (about 350), optionally filtered. Useful for picking the exact word to filter other tools by.",
    { query: z.string().optional().describe("Part of a cuisine name, e.g. \"korean\"."), limit: limit(400) },
    async (a) => {
      const q = a.query?.toLowerCase();
      const list = (await beli.cuisines()).filter((c) => !q || c.toLowerCase().includes(q));
      return { total_matching: list.length, cuisines: list.slice(0, a.limit) };
    },
  );

  tool(
    "popular_in_city",
    "Places that are popular on Beli in a city right now, marked with whether you've been or bookmarked them. Use Beli's \"City, ST\" form (see list_cities), e.g. \"Boston, MA\".",
    {
      city: z.string().min(1).describe('City as Beli writes it, e.g. "Boston, MA" or "London".'),
      area: filters.area,
      cuisine: filters.cuisine,
      hide_been: z.boolean().default(false).describe("Leave out places you've already ranked."),
      category,
      limit: limit(25),
    },
    async (a) => {
      const [list, status] = await Promise.all([beli.popularInCity(a.city), myStatus(a.category)]);
      const rows = list
        .filter((b) => b && typeof b.id === "number")
        .filter((b) => matchesFilter(b, { area: a.area, cuisine: a.cuisine }))
        .filter((b) => !a.hide_been || !status.been.has(b.id));
      return {
        city: a.city,
        total_matching: rows.length,
        places: rows.slice(0, a.limit).map((b) => ({
          ...slimBusiness(b),
          ...(status.been.has(b.id) ? { your_score: roundScore(status.been.get(b.id)!.score) } : {}),
          ...(status.wtt.has(b.id) ? { on_your_want_to_try: true } : {}),
        })),
      };
    },
  );

  tool(
    "browse_lists",
    "Beli's curated, published lists (\"Top 12 Ramen in the U.S.\", \"Top 10 Boston Chinatown\" and over a thousand more). Search by words in the title or description. Read one with read_list.",
    {
      query: z.string().optional().describe('Words to look for, e.g. "ramen" or "Boston".'),
      category: z.string().optional().describe("Only lists in this category code, e.g. RES or BAR."),
      limit: limit(25),
    },
    async (a) => {
      const words = (a.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const lists = (await beli.publishedLists()).filter((l) => {
        if (a.category && l.category !== a.category) return false;
        const hay = `${l.title ?? ""} ${l.description ?? ""} ${JSON.stringify(l.keywords ?? "")}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      return {
        total_matching: lists.length,
        lists: lists.slice(0, a.limit).map((l) => ({
          list_id: l.id,
          title: l.title,
          ...(l.description ? { description: l.description } : {}),
          ...(l.category ? { category: l.category } : {}),
          ...(l.ranked ? { ranked: true } : {}),
          ...(l.publish_dt ? { published: String(l.publish_dt).slice(0, 10) } : {}),
          ...(l.quick_link ? { link: l.quick_link } : {}),
        })),
      };
    },
  );

  tool(
    "read_list",
    "Read one of Beli's published lists in full by list_id (from browse_lists or a notification): its places in rank order, marked with whether you've been (and your score) or bookmarked each.",
    { list_id: z.number().int().describe("Published list id from browse_lists."), category, limit: limit(100) },
    async (a) => {
      const [items, lists, status] = await Promise.all([
        beli.publishedListItems(a.list_id),
        beli.publishedLists().catch(() => []),
        myStatus(a.category),
      ]);
      const meta = lists.find((l) => l.id === a.list_id);
      const places = items
        .filter((it) => it.business && typeof it.business.id === "number")
        .sort((x, y) => (x.rank ?? Infinity) - (y.rank ?? Infinity));
      return {
        list_id: a.list_id,
        ...(meta?.title ? { title: meta.title } : {}),
        ...(meta?.description ? { description: meta.description } : {}),
        places: places.slice(0, a.limit).map((it, i) => {
          const b = it.business!;
          return {
            position: it.rank ?? i + 1,
            ...slimBusiness(b),
            ...(it.subtitle ? { subtitle: it.subtitle } : {}),
            ...(it.description ? { blurb: it.description } : {}),
            ...(status.been.has(b.id) ? { your_score: roundScore(status.been.get(b.id)!.score) } : {}),
            ...(status.wtt.has(b.id) ? { on_your_want_to_try: true } : {}),
          };
        }),
      };
    },
  );

  tool(
    "read_guide",
    "Read one user-made Beli guide in full by guide id (from get_guides): its places, with the author's scores, notes and favourite dishes, marked with whether you've been or bookmarked each. For Beli's published Top-N lists use read_list instead.",
    { guide_id: z.number().int().describe("Guide id from get_guides."), category, limit: limit(100) },
    async (a) => {
      const [view, status] = await Promise.all([beli.listView(a.guide_id), myStatus(a.category)]);
      const p = view.playlist ?? {};
      const items = (view.results ?? []).filter((r) => r.business && typeof r.business.id === "number");
      return {
        guide_id: a.guide_id,
        title: p.full_title ?? p.name,
        ...(p.subtitle ? { subtitle: p.subtitle } : {}),
        ...(view.city ? { city: view.city } : {}),
        ...(view.user ? { by: slimUser(view.user) } : {}),
        places: items.slice(0, a.limit).map((r, i) => {
          const b = r.business!;
          return {
            position: i + 1,
            ...slimBusiness(b),
            ...(typeof r.score === "number" ? { score: roundScore(r.score) } : {}),
            ...(r.notes ? { notes: r.notes } : {}),
            ...(r.favorite_dishes && (!Array.isArray(r.favorite_dishes) || r.favorite_dishes.length)
              ? { favorite_dishes: trim(r.favorite_dishes, 10) }
              : {}),
            ...(status.been.has(b.id) ? { your_score: roundScore(status.been.get(b.id)!.score) } : {}),
            ...(status.wtt.has(b.id) ? { on_your_want_to_try: true } : {}),
          };
        }),
      };
    },
  );

  tool(
    "get_guides",
    "Guides someone has made on Beli (yours by default): each guide with its places. Read one in full with read_guide.",
    { user: userRef, limit: limit(50) },
    async (a) => {
      const u = await resolveUser(beli, a.user);
      const [guides, items] = await Promise.all([beli.guides(u.id), beli.guideItems(u.id)]);
      return { user: u.name, count: guides.length, guides: trim(guides, a.limit), items: trim(items, a.limit) };
    },
  );

  // ---------- reservations ----------

  tool(
    "check_availability",
    "Open reservations at one restaurant on a date for a party size, through whichever booking platform it uses (OpenTable, Resy, SevenRooms, Tock). Returns each open time with seating options and a link to book it, plus card and cancellation terms. Narrow with after/before.",
    {
      ...placeRef,
      date: DATE,
      party_size: PARTY,
      after: TIME.optional().describe('Only times at or after this, 24h "HH:MM", e.g. "18:00".'),
      before: TIME.optional().describe('Only times at or before this, 24h "HH:MM", e.g. "21:30".'),
    },
    async (a) => {
      checkDate(a.date);
      const { id, note } = await resolvePlace(a);
      const [slots, release] = await Promise.all([
        beli.reservationSlots(id, a.date, a.party_size),
        beli.reservationRelease(id).catch(() => null),
      ]);
      const inWindow = slots.filter((s) => {
        const m = slotMinutes(s);
        return (!a.after || m >= hhmm(a.after)) && (!a.before || m <= hhmm(a.before));
      });
      const times = groupSlots(inWindow);
      return {
        ...(note ? { note } : {}),
        business_id: id,
        place: slots[0]?.venue_name,
        date: a.date,
        party_size: a.party_size,
        open_times: times.length,
        ...(times.length
          ? { ...bookingTerms(inWindow), times, how_to_book: HOW_TO_BOOK }
          : {
              message: slots.length
                ? "Tables are open that day, but none in that time window. Widen after/before."
                : "No open tables found. The place may be full, not take reservations online, or use a platform Beli can't see.",
            }),
        ...(release?.plain_text ? { release_rule: release.plain_text } : {}),
      };
    },
  );

  tool(
    "find_tables",
    "Which of several restaurants have a table near a time: checks up to 30 places in one go. Give business_ids, or source \"want_to_try\" to check your Want to Try list (filter it with city). Ideal for \"where can we get a table Saturday at 7 for 4?\".",
    {
      date: DATE,
      time: TIME.describe('Target time, 24h "HH:MM", e.g. "19:00". Beli returns open tables around it.'),
      party_size: PARTY,
      business_ids: z.array(z.number().int()).max(30).optional().describe("Beli business ids to check."),
      source: z.enum(["want_to_try"]).optional().describe("Check your Want to Try list instead of business_ids."),
      city: filters.city,
      max_places: z.number().int().min(1).max(30).default(20).describe("Most places to check from the source list."),
    },
    async (a) => {
      checkDate(a.date);
      const names = new Map<number, string>();
      let ids = a.business_ids ?? [];
      if (!ids.length) {
        if (a.source !== "want_to_try") throw new Error('Give business_ids, or source: "want_to_try".');
        const wtt = await beli.wantToTry(await beli.userId(), "RES");
        const filtered = wtt.filter((w) => matchesFilter(w.business, { city: a.city }));
        for (const w of filtered) names.set(w.business.id, w.business.name);
        ids = filtered.map((w) => w.business.id).slice(0, a.max_places);
        if (!ids.length) return { message: a.city ? `Nothing on your Want to Try list matches "${a.city}".` : "Your Want to Try list is empty." };
      }
      const results: { business_id: number; name?: string; slots: ReservationSlot[]; empty?: string }[] = [];
      for (let i = 0; i < ids.length; i += 10) {
        const chunk = ids.slice(i, i + 10);
        const { byBusiness } = await beli.reservationSlotsMany(chunk, a.date, a.party_size, a.time);
        for (const id of chunk) {
          const r = byBusiness.get(id);
          results.push({ business_id: id, name: names.get(id) ?? r?.slots[0]?.venue_name, slots: r?.slots ?? [], empty: r?.empty });
        }
      }
      const target = hhmm(a.time);
      const closest = (r: (typeof results)[number]) => Math.min(...r.slots.map((s) => Math.abs(slotMinutes(s) - target)));
      const open = results.filter((r) => r.slots.length).sort((x, y) => closest(x) - closest(y));
      return {
        date: a.date,
        time: a.time,
        party_size: a.party_size,
        checked: results.length,
        with_tables: open.length,
        places: open.map((r) => ({
          business_id: r.business_id,
          name: r.name,
          ...bookingTerms(r.slots),
          times: groupSlots(r.slots),
        })),
        ...(results.length > open.length
          ? { no_tables: results.filter((r) => !r.slots.length).map((r) => r.name ?? r.business_id) }
          : {}),
        ...(open.length ? { how_to_book: HOW_TO_BOOK } : {}),
      };
    },
  );

  tool(
    "my_reservations",
    "Your reservations on Beli: upcoming tables booked through Beli, shared reservations you claimed, reservations you posted for others, and your reservation-sharing priority level and credits.",
    { include_past: z.boolean().default(false).describe("Also list past bookings.") },
    async (a) => {
      const [booked, claimed, shared, priority] = await Promise.all([
        beli.bookedReservations(!a.include_past),
        beli.reservationPostings("claimed"),
        beli.reservationPostings("shared"),
        beli.reservationPriority().catch(() => ({}) as Record<string, unknown>),
      ]);
      return {
        booked_upcoming: booked.upcoming,
        ...(a.include_past ? { booked_past: booked.past } : {}),
        claimed: claimed.map(slimPosting),
        posted_by_you: shared.map(slimPosting),
        sharing_priority: {
          level: priority.priority,
          ...(priority.credits_available !== undefined ? { credits_available: priority.credits_available } : {}),
          ...(priority.subtitle ? { note: priority.subtitle } : {}),
        },
      };
    },
  );

  tool(
    "release_schedule",
    "When a hard-to-book restaurant releases its tables (e.g. Don Angie: 6 days ahead at 9:00 AM ET on Resy). Give a date and it works out exactly when that date's tables drop, in the restaurant's time zone, and whether that's already happened, so you can set a reminder. Beli tracks this for many hard-to-book places, not all.",
    { ...placeRef, date: DATE.optional().describe("The date you want to dine, YYYY-MM-DD.") },
    async (a) => {
      const { id, note } = await resolvePlace(a);
      const rule = await beli.reservationRelease(id);
      if (!rule) {
        return {
          ...(note ? { note } : {}),
          business_id: id,
          known: false,
          message: "Beli doesn't track when this place releases reservations. Use check_availability to look for open tables now.",
        };
      }
      const base = {
        ...(note ? { note } : {}),
        business_id: id,
        place: rule.business?.name,
        known: true,
        rule: rule.plain_text ?? `Reservations open ${rule.number} ${rule.unit} in advance at ${rule.time.slice(0, 5)}`,
        ...(rule.platform ? { platform: rule.platform } : {}),
      };
      if (!a.date) return base;
      checkDate(a.date);
      const { at, local, tz } = releaseFor(rule, a.date);
      const opened = at.getTime() <= Date.now();
      return {
        ...base,
        date: a.date,
        tables_release_at: local,
        tables_release_at_utc: at.toISOString(),
        timezone: tz,
        already_open: opened,
        tip: opened
          ? "Those tables are already released. Run check_availability to see what's left."
          : `Be ready a minute or two before ${local}; the best tables go fast.`,
      };
    },
  );

  tool(
    "shared_reservations",
    "Beli's reservation marketplace: tables other members shared that you can claim right now, and the tables members claimed today. Claim them in the Beli app.",
    { limit: limit(20) },
    async (a) => {
      const [claimable, today] = await Promise.all([beli.claimableReservations(), beli.reservationsClaimedToday()]);
      return {
        claimable_now: claimable.slice(0, a.limit).map(slimPosting),
        ...(claimable.length ? {} : { note: "Nothing to claim right now. Your priority level (see my_reservations) decides how early you see shared tables." }),
        claimed_today: today.slice(0, a.limit).map(slimPosting),
      };
    },
  );

  // ---------- one place, deeper ----------

  tool(
    "place_score_distribution",
    "How Beli members score a place: how many have ranked it and a histogram of their scores from 0 to 10, plus the share scoring 8 or more. Good for telling a crowd favourite from a divisive spot.",
    placeRef,
    async (a) => {
      const { id, note } = await resolvePlace(a);
      const [buckets, count] = await Promise.all([beli.scoreHistogram(id), beli.countRated(id)]);
      const total = buckets.reduce((s, b) => s + (b.count ?? 0), 0);
      const width = buckets.length ? 10 / buckets.length : 0.5;
      const histogram = buckets.map((b, i) => ({
        range: `${(i * width).toFixed(1)}-${((i + 1) * width).toFixed(1)}`,
        count: b.count ?? 0,
      }));
      const high = histogram.filter((_, i) => i * width >= 8 - 1e-9).reduce((s, b) => s + b.count, 0);
      return {
        ...(note ? { note } : {}),
        business_id: id,
        members_ranked: count,
        ...(total
          ? {
              share_scoring_8_plus: Math.round((high / total) * 100) / 100,
              histogram_sample_size: total,
            }
          : {}),
        histogram,
      };
    },
  );

  tool(
    "dish_recommendations",
    "What to order: the dishes Beli members recommend most at a place, with how many recommend each.",
    { ...placeRef, limit: limit(15) },
    async (a) => {
      const { id, note } = await resolvePlace(a);
      const dishes = await beli.dishRecs(id);
      return {
        ...(note ? { note } : {}),
        business_id: id,
        dishes: dishes.slice(0, a.limit).map((d) => ({
          dish: d.name,
          ...(d.meta ? { popularity: d.meta } : {}),
          ...(d.photo?.favorite_dish ? { a_members_favourite: true } : {}),
        })),
      };
    },
  );

  // ---------- people, profile and activity ----------

  tool(
    "people_you_may_know",
    "People Beli suggests you follow (friends of friends, contacts and so on), skipping anyone you already follow.",
    { limit: limit(25) },
    async (a) => {
      const me = await beli.userId();
      const [suggested, following] = await Promise.all([beli.peopleYouMayKnow(), beli.following(me)]);
      const followed = new Set(following.map((u) => u.id));
      const list = suggested.filter((u) => !followed.has(u.id));
      return { count: list.length, people: list.slice(0, a.limit).map(slimUser) };
    },
  );

  tool(
    "leaderboard",
    "Beli's all-members leaderboard by number of places ranked. Names the people you follow, and shows where you stand if you're on it.",
    { limit: limit(25) },
    async (a) => {
      const me = await beli.userId();
      const [board, following] = await Promise.all([beli.leaderboard(), beli.following(me).catch(() => [])]);
      const names = new Map(following.map((u) => [u.id, displayName(u)]));
      const yourIndex = board.findIndex((r) => r.user === me);
      return {
        ...(yourIndex >= 0 ? { your_position: yourIndex + 1 } : { your_position: "not on the leaderboard" }),
        top: board.slice(0, a.limit).map((r, i) => ({
          position: i + 1,
          places_ranked: r.count,
          ...(r.user === me ? { who: "you" } : names.has(r.user) ? { who: names.get(r.user) } : { user_id: r.user }),
        })),
      };
    },
  );

  tool(
    "get_profile_stats",
    "Your Beli stats in one place: places ranked (all time and this year), Want to Try size, current ranking streak, and your average score by cuisine and city.",
    {},
    async () => {
      const me = await beli.me();
      const stat = async <T,>(f: () => Promise<T>) => {
        try {
          return await f();
        } catch (e) {
          return `unavailable (${e instanceof Error ? e.message.slice(0, 80) : "error"})`;
        }
      };
      const [been, wtt, thisYear, streak, averages] = await Promise.all([
        beli.rankings(me.id, "RES"),
        beli.wantToTry(me.id, "RES"),
        stat(() => beli.rankedThisYear(me.id)),
        stat(() => beli.streak()),
        stat(() => beli.scoreAverages(me.id)),
      ]);
      const scores = been.map((r) => r.score).filter((s): s is number => typeof s === "number");
      return {
        ...slimUser(me),
        restaurants_ranked: been.length,
        ranked_this_year: thisYear,
        want_to_try: wtt.length,
        streak,
        your_average_score: scores.length ? roundScore(scores.reduce((s, x) => s + x, 0) / scores.length) : null,
        averages_by_city_and_cuisine: typeof averages === "string" ? averages : trim(averages, 25),
      };
    },
  );

  tool(
    "shared_meals",
    "How many meals you've logged together with a friend on Beli.",
    { user: z.string().describe("Friend's username, name or user id.") },
    async (a) => {
      const them = await resolveUser(beli, a.user);
      return { friend: them.name, shared_meals: trim(await beli.sharedMeals(them.id), 20) };
    },
  );

  tool(
    "get_notifications",
    "Your Beli notifications: new lists, friends' activity, follows and reactions. Newest first.",
    { unread_only: z.boolean().default(false), limit: limit(25) },
    async (a) => {
      const all = await beli.notifications();
      const rows = all.filter((n) => !a.unread_only || n.status === "UNREAD");
      return {
        unread: all.filter((n) => n.status === "UNREAD").length,
        notifications: rows.slice(0, a.limit).map((n) => {
          const biz = n.business as Business | null | undefined;
          return {
            when: n.sent_dt,
            type: n.event_type,
            text: n.body,
            ...(n.status === "UNREAD" ? { unread: true } : {}),
            ...(biz && typeof biz === "object" && typeof biz.id === "number" ? { place: slimBusiness(biz) } : {}),
            ...(typeof n.internal_url === "string" && /\/published-list\/(\d+)/.test(n.internal_url)
              ? { list_id: Number(n.internal_url.match(/\/published-list\/(\d+)/)![1]) }
              : {}),
          };
        }),
      };
    },
  );

  tool("get_referral_link", "Your personal Beli invite link, to share with friends.", {}, async () => ({
    referral_link: await beli.referralLink(),
  }));

  tool(
    "list_my_photos",
    "Your photos at a place (or a friend's with user), with photo ids for delete_photo.",
    { ...placeRef, user: userRef },
    async (a) => {
      const { id, note } = await resolvePlace(a);
      const u = await resolveUser(beli, a.user);
      const photos = (await beli.photos(id, u.id)).filter((p) => p.status !== "DELETED");
      return {
        ...(note ? { note } : {}),
        user: u.name,
        business_id: id,
        count: photos.length,
        photos: photos.map((p) => ({
          photo_id: p.id,
          ...(p.description ? { caption: p.description } : {}),
          ...(p.favorite_dish === true || p.favorite_dish === "true" ? { favorite_dish: true } : {}),
          ...(p.created_dt ? { added: String(p.created_dt).slice(0, 10) } : {}),
          ...(p.image ? { url: p.image } : {}),
        })),
      };
    },
  );

  // ---------- writes (opt-in) ----------

  if (writesEnabled()) {
    const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    tool(
      "add_want_to_try",
      "Add a place to your Want to Try list. Give business_id, or place_id from search_places for places without one.",
      { business_id: z.number().int().optional(), place_id: z.string().optional(), category },
      async (a) => {
        let id = a.business_id;
        let name: string | undefined;
        if (id === undefined && a.place_id) {
          const b = await beli.businessByPlaceId(a.place_id);
          id = b?.id;
          name = b?.name;
        }
        if (id === undefined) throw new Error("Give business_id or place_id.");
        await beli.addWantToTry(id, a.category);
        return { added: true, business_id: id, ...(name ? { name } : {}) };
      },
      WRITE,
    );
    tool(
      "remove_want_to_try",
      "Remove a place from your Want to Try list.",
      { business_id: z.number().int(), category },
      async (a) => {
        await beli.removeWantToTry(a.business_id, a.category);
        return { removed: true, business_id: a.business_id };
      },
      { ...WRITE, destructiveHint: true },
    );

    // ----- rankings and notes -----

    tool(
      "rank_place",
      "Rank a place you've been to (adds it to your Been list and posts to your feed, as the app does). Give how it was: liked, fine or disliked; Beli works out the 0-10 score. Optionally a visit date and a written note.",
      {
        ...placeRef,
        sentiment: z.enum(["liked", "fine", "disliked"]).describe("How it was: liked (green), fine (yellow) or disliked (red)."),
        visit_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD; defaults to today."),
        notes: z.string().max(2000).optional().describe("Optional written review to attach."),
        category,
      },
      async (a) => {
        const { id, note } = await resolvePlace(a);
        const mine = (await beli.rankings(await beli.userId(), a.category)).find((r) => r.business.id === id);
        if (mine) {
          throw new Error(
            `You've already ranked ${mine.business.name} (${roundScore(mine.score)}). Use delete_ranking first to re-rank it.`,
          );
        }
        const r = await beli.addRanking({ businessId: id, category: a.category, sentiment: a.sentiment, visitDate: a.visit_date });
        let noteSaved: boolean | string | undefined;
        if (a.notes) {
          noteSaved = await beli.setNote(id, a.notes).then(
            () => true,
            (e) => `ranking saved, but the note failed: ${e instanceof Error ? e.message.slice(0, 100) : e}`,
          );
        }
        return {
          ...(note ? { note } : {}),
          ranked: true,
          ranking_id: r.results?.id,
          place: r.results?.business ? slimBusiness(r.results.business) : { business_id: id },
          score: roundScore(r.score ?? r.results?.score ?? null),
          visit_dates: r.results?.visit_dates,
          ...(noteSaved !== undefined ? { note_saved: noteSaved } : {}),
        };
      },
      WRITE,
    );

    tool(
      "delete_ranking",
      "Remove one of your rankings (takes the place off your Been list, along with its score). Find it by business_id or name.",
      { ...placeRef, category },
      async (a) => {
        const { id } = await resolvePlace(a);
        const mine = (await beli.rankings(await beli.userId(), a.category)).find((r) => r.business.id === id);
        if (!mine) throw new Error(`You haven't ranked business ${id} in category ${a.category}.`);
        await beli.deleteRanking(mine.id);
        return { deleted: true, ranking_id: mine.id, place: slimBusiness(mine.business), score_was: roundScore(mine.score) };
      },
      { ...WRITE, destructiveHint: true },
    );

    tool(
      "set_place_notes",
      "Write or replace your note (written review) on a place. An empty string clears it.",
      { ...placeRef, text: z.string().max(2000) },
      async (a) => {
        const { id, note } = await resolvePlace(a);
        await beli.setNote(id, a.text);
        return { ...(note ? { note } : {}), saved: true, business_id: id, text: a.text };
      },
      WRITE,
    );

    // ----- following -----

    tool(
      "follow_user",
      "Follow someone on Beli (they get notified, as with the app).",
      { user: z.string().describe("Username, name or user id (find_people helps).") },
      async (a) => {
        const u = await resolveUser(beli, a.user);
        if (u.isMe) throw new Error("That's you.");
        if (await beli.followEdge(u.id)) return { following: true, already: true, user: u.name };
        await beli.follow(u.id);
        return { following: true, user: u.name, user_id: u.id };
      },
      WRITE,
    );

    tool(
      "unfollow_user",
      "Stop following someone on Beli.",
      { user: z.string().describe("Username, name or user id.") },
      async (a) => {
        const u = await resolveUser(beli, a.user);
        const edge = await beli.followEdge(u.id);
        if (!edge) return { following: false, already: true, user: u.name };
        await beli.unfollow(edge.id);
        return { following: false, user: u.name, user_id: u.id };
      },
      { ...WRITE, destructiveHint: true },
    );

    // ----- photos -----

    tool(
      "upload_photo",
      "Upload a photo of a place from a file on this computer (JPEG, PNG, HEIC or WebP, up to 15 MB). It appears on your profile and the place's page. Optional caption and favourite-dish flag.",
      {
        ...placeRef,
        image_path: z.string().describe("Absolute path to the image file."),
        caption: z.string().max(500).optional().describe("Caption, e.g. the dish name."),
        favorite_dish: z.boolean().default(false).describe("Mark it as a favourite dish."),
      },
      async (a) => {
        const mime = IMAGE_TYPES[extname(a.image_path).toLowerCase()];
        if (!mime) throw new Error(`Unsupported image type: ${extname(a.image_path) || "(none)"}. Use JPEG, PNG, HEIC or WebP.`);
        const image = await readFile(a.image_path);
        if (image.byteLength > 15 * 1024 * 1024) throw new Error("Image is over 15 MB.");
        const { id, note } = await resolvePlace(a);
        const r = await beli.uploadPhoto({
          businessId: id,
          image,
          filename: basename(a.image_path),
          mime,
          caption: a.caption,
          favoriteDish: a.favorite_dish,
        });
        return { ...(note ? { note } : {}), uploaded: true, photo_id: r?.id, business_id: id };
      },
      WRITE,
    );

    tool(
      "delete_photo",
      "Delete one of your photos by photo_id (from list_my_photos or upload_photo).",
      { photo_id: z.number().int() },
      async (a) => {
        await beli.deletePhoto(a.photo_id);
        return { deleted: true, photo_id: a.photo_id };
      },
      { ...WRITE, destructiveHint: true },
    );
  }

  return names;
}
