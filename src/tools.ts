import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BeliClient, type Business, type RankingRow } from "./client.js";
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
    {
      business_id: z.number().int().optional().describe("Beli business id (from search_places or any list)."),
      name: z.string().optional().describe("Or a place name to search for."),
      city: z.string().optional().describe("City to help the name search."),
      category,
    },
    async (a) => {
      let id = a.business_id;
      let business: Business | null = null;
      let note: string | undefined;
      if (id === undefined) {
        if (!a.name) throw new Error("Give business_id or name.");
        const hits = await beli.searchPlaces(a.name, a.city);
        const top = hits[0];
        if (!top) throw new Error(`No place found for "${a.name}".`);
        if (typeof top.business === "number") id = top.business;
        else {
          business = await beli.businessByPlaceId(top.place_id);
          id = business?.id;
        }
        if (id === undefined) throw new Error(`Found "${slimPrediction(top).name}" but Beli has no business id for it.`);
        if (hits.length > 1) note = `Matched "${slimPrediction(top).name}" (${slimPrediction(top).address ?? ""}); other matches exist, pass business_id to be exact.`;
      }
      const bid = id;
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
  }

  return names;
}
