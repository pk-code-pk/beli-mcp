import type { Business, BeliUser, BookmarkRow, RankingRow, SearchPrediction } from "./client.js";

export type SlimPlace = {
  business_id: number;
  name: string;
  area?: string;
  cuisines?: string[];
  price?: string;
};

const PRICE = ["", "$", "$$", "$$$", "$$$$"];

export function slimBusiness(b: Business): SlimPlace {
  const area = [b.neighborhood, b.borough, b.city].filter((x, i, a) => x && a.indexOf(x) === i).join(", ");
  const out: SlimPlace = { business_id: b.id, name: b.name };
  if (area) out.area = area;
  if (b.cuisines?.length) out.cuisines = b.cuisines;
  if (typeof b.price === "number" && PRICE[b.price]) out.price = PRICE[b.price];
  return out;
}

export function slimRanking(r: RankingRow) {
  const visits = (r.visit_dates ?? []).filter(Boolean);
  return {
    ...slimBusiness(r.business),
    score: roundScore(r.score),
    ...(visits.length ? { visits: visits.length } : {}),
    ...(r.latest_visit_date ? { last_visit: r.latest_visit_date } : {}),
  };
}

export function slimBookmark(b: BookmarkRow) {
  return { ...slimBusiness(b.business), ...(b.start_dt ? { added: String(b.start_dt).slice(0, 10) } : {}) };
}

export function slimUser(u: BeliUser) {
  const name = u.full_name || [u.first_name, u.last_name].filter(Boolean).join(" ") || undefined;
  return { user_id: u.id, username: u.username, ...(name ? { name } : {}), ...(u.public === false ? { private: true } : {}) };
}

export function slimPrediction(p: SearchPrediction) {
  return {
    name: p.structured_formatting?.main_text ?? p.description ?? "?",
    address: p.structured_formatting?.secondary_text,
    business_id: typeof p.business === "number" ? p.business : null,
    place_id: p.place_id,
    ...(p.default_category ? { category: p.default_category } : {}),
  };
}

export function roundScore(s: number | null | undefined): number | null {
  return typeof s === "number" ? Math.round(s * 10) / 10 : null;
}

export function displayName(u: BeliUser): string {
  return u.full_name || u.username || u.first_name || u.id.slice(0, 8);
}

export type PlaceFilter = { city?: string; area?: string; cuisine?: string; name?: string };

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

/** Case- and accent-insensitive substring filters on a business. */
export function matchesFilter(b: Business, f: PlaceFilter): boolean {
  const has = (hay: (string | null | undefined)[], needle?: string) =>
    !needle || hay.some((h) => h && norm(h).includes(norm(needle)));
  return (
    has([b.city, b.borough, b.neighborhood], f.city) &&
    has([b.neighborhood, b.borough, b.city], f.area) &&
    has(b.cuisines ?? [], f.cuisine) &&
    has([b.name], f.name)
  );
}

const NOISE = new Set([
  "businesshours_set",
  "businessdistinction_set",
  "businessHoursConfig",
  "has_res_links",
  "has_delivery_links",
  "has_no_show_fee",
  "has_cover_photo",
  "reservation_venue_id",
  "external_place_key",
  "quick_link",
  "tz",
  "lat",
  "lng",
  "icon",
  "internal_url",
  "external_url",
  "button_label",
  "photo",
  "profile_photo",
  "instagram_url",
  "tiktok_url",
  "has_supper_club",
  "has_vip",
  "is_playlist_eligible",
  "price_key",
  "status",
]);

/**
 * Shrink an unknown API response for the model: drop UI-only fields, collapse
 * nested businesses to their essentials and cap long arrays.
 */
export function trim(value: unknown, maxItems = 50, depth = 0): unknown {
  if (depth > 6) return "…";
  if (Array.isArray(value)) {
    const items = value.slice(0, maxItems).map((v) => trim(v, maxItems, depth + 1));
    if (value.length > maxItems) items.push(`… ${value.length - maxItems} more`);
    return items;
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.id === "number" && typeof o.name === "string" && ("place_id" in o || "cuisines" in o)) {
      return slimBusiness(o as Business);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (NOISE.has(k) || v === null || v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      out[k] = trim(v, maxItems, depth + 1);
    }
    return out;
  }
  return value;
}
