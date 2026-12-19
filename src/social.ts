import type { BeliClient, BeliUser, Business, RankingRow } from "./client.js";
import { BeliError } from "./client.js";
import { displayName } from "./format.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ResolvedUser = { id: string; name: string; isMe: boolean };

/**
 * Turn "me", a user id, a username or a display name into a Beli user.
 * Looks in the people you follow first, then falls back to Beli's user search.
 */
export async function resolveUser(beli: BeliClient, ref?: string | null): Promise<ResolvedUser> {
  const me = await beli.userId();
  const r = (ref ?? "").trim().replace(/^@/, "");
  if (!r || ["me", "myself", "i", "self"].includes(r.toLowerCase())) return { id: me, name: "you", isMe: true };
  if (UUID.test(r)) return { id: r, name: r, isMe: r === me };

  const lc = r.toLowerCase();
  const pick = (users: BeliUser[]): BeliUser | null => {
    const exact = users.filter(
      (u) => u.username?.toLowerCase() === lc || u.full_name?.toLowerCase() === lc,
    );
    if (exact.length >= 1) return exact[0]!;
    const partial = users.filter(
      (u) =>
        u.username?.toLowerCase().includes(lc) ||
        u.full_name?.toLowerCase().includes(lc) ||
        u.first_name?.toLowerCase() === lc,
    );
    if (partial.length === 1) return partial[0]!;
    if (partial.length > 1) {
      throw new BeliError(
        `"${ref}" matches several people: ` +
          partial
            .slice(0, 8)
            .map((u) => `${displayName(u)} (@${u.username})`)
            .join(", ") +
          ". Use their username.",
      );
    }
    return null;
  };

  const followed = pick(await beli.following(me));
  if (followed) return { id: followed.id, name: displayName(followed), isMe: followed.id === me };

  const found = pick(await beli.searchUsers(r));
  if (found) return { id: found.id, name: displayName(found), isMe: found.id === me };
  throw new BeliError(`Couldn't find a Beli user matching "${ref}". Try find_people first.`);
}

/** Pearson correlation of paired scores, or null with fewer than 3 pairs. */
export function pearson(pairs: [number, number][]): number | null {
  const n = pairs.length;
  if (n < 3) return null;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
  const my = pairs.reduce((s, p) => s + p[1], 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return Math.round((sxy / Math.sqrt(sxx * syy)) * 100) / 100;
}

export type Pick = {
  business: Business;
  fans: { name: string; score: number }[];
};

/**
 * Aggregate several people's ranked lists into one table keyed by business,
 * keeping each person's score.
 */
export function aggregate(lists: { name: string; rows: RankingRow[] }[]): Map<number, Pick> {
  const out = new Map<number, Pick>();
  for (const { name, rows } of lists) {
    for (const r of rows) {
      if (typeof r.score !== "number") continue;
      const entry = out.get(r.business.id) ?? { business: r.business, fans: [] };
      entry.fans.push({ name, score: r.score });
      out.set(r.business.id, entry);
    }
  }
  return out;
}

/** Run `fn` over items one by one (the client already throttles), collecting failures. */
export async function eachSettled<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
): Promise<{ ok: { item: T; value: R }[]; failed: { item: T; error: string }[] }> {
  const ok: { item: T; value: R }[] = [];
  const failed: { item: T; error: string }[] = [];
  for (const item of items) {
    try {
      ok.push({ item, value: await fn(item) });
    } catch (e) {
      failed.push({ item, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok, failed };
}
