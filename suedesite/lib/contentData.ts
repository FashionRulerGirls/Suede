/* Suede — reviews & inquiries data access. Writes from the create forms and
   reads for the member's own profile feed. Media upload is handled separately
   (deferred); rows persist without photos for now. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { inchesToHeight, inchesDisplay } from './profileData';

// ── helpers ────────────────────────────────────────────────────────
// Resolve a brand name to an existing Capsule brand row. Non-capsule brands
// stay as free text with a null brand_id.
export async function resolveBrandId(sb: SupabaseClient, name?: string | null): Promise<string | null> {
  const q = (name || '').trim();
  if (!q) return null;
  const { data } = await sb.from('brands').select('id').ilike('name', q).limit(1).maybeSingle();
  return (data as any)?.id ?? null;
}

// Values placed inside a PostgREST or()/and() filter string must be wrapped in
// double quotes when they may contain reserved characters (commas, parens,
// dots), or they get parsed as filter syntax. Escape embedded " and \.
function pgrstQuote(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// A display-string snapshot of the member's current measurements, stored on the
// review/inquiry so the card shows the fit even if the profile changes later.
async function measurementSnapshot(sb: SupabaseClient, userId: string) {
  const { data } = await sb
    .from('measurements')
    .select('height_in,bust_in,waist_in,hips_in')
    .eq('user_id', userId)
    .maybeSingle();
  if (!data) return null;
  const m = data as any;
  return {
    height: inchesToHeight(m.height_in) || undefined,
    bust: inchesDisplay(m.bust_in) || undefined,
    waist: inchesDisplay(m.waist_in) || undefined,
    hips: inchesDisplay(m.hips_in) || undefined,
  };
}

const clampRating = (n: any) => {
  const v = Number(n);
  return v >= 1 && v <= 5 ? Math.round(v) : null; // 0 / unrated → null (satisfies 1–5 check)
};

// Average of the product-level rated dimensions, to the nearest half-star (for
// card display). Customer service is intentionally excluded — it's a brand-level
// rating (see brand_service_ratings), not a per-product one.
function ratingAverage(row: any): number | null {
  const vals = ['rating_sizing', 'rating_material', 'rating_value', 'rating_photos']
    .map((k) => row[k]).filter((v) => v != null);
  if (!vals.length) return null;
  const avg = vals.reduce((a: number, b: number) => a + b, 0) / vals.length;
  return Math.round(avg * 2) / 2;
}

// ── writes ─────────────────────────────────────────────────────────
export type NewReview = {
  brandName?: string;
  productName: string;
  productUrl?: string;
  contentLink?: string;
  sizeScale?: string;
  sizeValue?: string;
  sizeOther?: string;
  ratings: { sizing: number; material: number; value: number; photos: number };
  body: string;
  recommend: boolean | null;
  hideMeasurements: boolean;
  sizeSatisfaction?: any;
  productImage?: string;
  productPrice?: string;
  startedAt?: string;
};

export async function createReview(sb: SupabaseClient, userId: string, r: NewReview) {
  const [brand_id, snap] = await Promise.all([
    resolveBrandId(sb, r.brandName),
    measurementSnapshot(sb, userId),
  ]);
  const { data, error } = await sb.from('reviews').insert({
    author_id: userId,
    brand_id,
    brand_name: r.brandName?.trim() || null,
    product_name: r.productName.trim(),
    product_url: r.productUrl?.trim() || null,
    product_image_url: r.productImage?.trim() || null,
    product_price: r.productPrice?.trim() || null,
    content_link: r.contentLink?.trim() || null,
    size_scale: r.sizeScale || null,
    size_value: r.sizeValue || null,
    size_other: r.sizeOther?.trim() || null,
    rating_sizing: clampRating(r.ratings.sizing),
    rating_material: clampRating(r.ratings.material),
    rating_value: clampRating(r.ratings.value),
    rating_photos: clampRating(r.ratings.photos),
    rating_service: null, // customer service is now a brand-level rating (0040)
    body: r.body.trim(),
    recommend: r.recommend,
    hide_measurements: !!r.hideMeasurements,
    measurements_snapshot: snap,
    size_satisfaction: r.sizeSatisfaction ?? null,
    review_started_at: r.startedAt || null,
  }).select('id').single();
  if (error) throw error;
  return data;
}

// Edits are allowed for 24h after posting.
export const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

// Catch accidental duplicate submissions: a review by the same member for the
// same brand + product within the last few minutes. Submitting can take a few
// seconds (size follow-ups, photo upload), so people re-click and double-post.
export async function findRecentDuplicateReview(
  sb: SupabaseClient,
  userId: string,
  brandName: string,
  productName: string,
  windowMinutes = 10,
) {
  if (!userId) return null;
  const sinceIso = new Date(Date.now() - windowMinutes * 60000).toISOString();
  const { data } = await sb
    .from('reviews')
    .select('id, created_at, product_name, brand_name')
    .eq('author_id', userId)
    .neq('status', 'removed')
    .gte('created_at', sinceIso)
    .order('created_at', { ascending: false })
    .limit(10);
  const pn = (productName || '').trim().toLowerCase();
  const bn = (brandName || '').trim().toLowerCase();
  if (!pn) return null;
  return (data || []).find((r: any) =>
    (r.product_name || '').trim().toLowerCase() === pn &&
    (r.brand_name || '').trim().toLowerCase() === bn,
  ) || null;
}export function canEditReview(createdAt?: string): boolean {
  if (!createdAt) return false;
  return Date.now() - new Date(createdAt).getTime() < EDIT_WINDOW_MS;
}

export async function updateReview(sb: SupabaseClient, userId: string, reviewId: string, r: Partial<NewReview>) {
  const patch: Record<string, any> = {};
  if (r.brandName !== undefined) {
    patch.brand_id = await resolveBrandId(sb, r.brandName);
    patch.brand_name = r.brandName?.trim() || null;
  }
  if (r.productName !== undefined) patch.product_name = r.productName.trim();
  if (r.productImage !== undefined) patch.product_image_url = r.productImage?.trim() || null;
  if (r.productPrice !== undefined) patch.product_price = r.productPrice?.trim() || null;
  if (r.contentLink !== undefined) patch.content_link = r.contentLink?.trim() || null;
  if (r.sizeScale !== undefined) patch.size_scale = r.sizeScale || null;
  if (r.sizeValue !== undefined) patch.size_value = r.sizeValue || null;
  if (r.sizeOther !== undefined) patch.size_other = r.sizeOther?.trim() || null;
  if (r.ratings) {
    patch.rating_sizing = clampRating(r.ratings.sizing);
    patch.rating_material = clampRating(r.ratings.material);
    patch.rating_value = clampRating(r.ratings.value);
    patch.rating_photos = clampRating(r.ratings.photos);
  }
  if (r.body !== undefined) patch.body = r.body.trim();
  if (r.recommend !== undefined) patch.recommend = r.recommend;
  if (r.hideMeasurements !== undefined) {
    patch.hide_measurements = !!r.hideMeasurements;
    // Un-hiding: the security trigger (0008) nulls measurements_snapshot whenever
    // a review is hidden, so once toggled off the snapshot is gone. Recompute it
    // from the author's current measurements so turning measurements back on
    // actually restores them. (When hiding, the trigger nulls it again.)
    if (!r.hideMeasurements) patch.measurements_snapshot = await measurementSnapshot(sb, userId);
  }
  if (r.sizeSatisfaction !== undefined) patch.size_satisfaction = r.sizeSatisfaction ?? null;
  const { error } = await sb.from('reviews').update(patch).eq('id', reviewId).eq('author_id', userId);
  if (error) throw error;
}

// Soft delete: hide from every feed (author-update RLS permits this; no hard
// delete policy needed). Media/comments remain but become unreachable.
export async function deleteReview(sb: SupabaseClient, userId: string, reviewId: string) {
  const { error } = await sb.from('reviews').update({ status: 'removed' }).eq('id', reviewId).eq('author_id', userId);
  if (error) throw error;
}

// Soft delete an inquiry: hide it from every feed (the inquiries_update RLS
// policy permits the author to flip status). Responses remain but unreachable.
export async function deleteInquiry(sb: SupabaseClient, userId: string, inquiryId: string) {
  const { error } = await sb.from('inquiries').update({ status: 'removed' }).eq('id', inquiryId).eq('author_id', userId);
  if (error) throw error;
}

export type NewInquiry = {
  brandName?: string;
  productName: string;
  productUrl?: string;
  category?: string;
  sizeScale?: string;
  sizeValue?: string;
  sizeOther?: string;
  body: string;
  hideMeasurements?: boolean;
  productImage?: string;
  productPrice?: string;
  startedAt?: string;
};

export async function createInquiry(sb: SupabaseClient, userId: string, q: NewInquiry) {
  const [brand_id, snap] = await Promise.all([
    resolveBrandId(sb, q.brandName),
    measurementSnapshot(sb, userId),
  ]);
  const { data, error } = await sb.from('inquiries').insert({
    author_id: userId,
    brand_id,
    brand_name: q.brandName?.trim() || null,
    product_name: q.productName.trim(),
    product_url: q.productUrl?.trim() || null,
    product_image_url: q.productImage?.trim() || null,
    product_price: q.productPrice?.trim() || null,
    category: q.category || null,
    size_scale: q.sizeScale || null,
    size_value: q.sizeValue || null,
    size_other: q.sizeOther?.trim() || null,
    body: q.body.trim(),
    hide_measurements: !!q.hideMeasurements,
    measurements_snapshot: snap,
    inquiry_started_at: q.startedAt || null,
  }).select('id').single();
  if (error) throw error;
  return data;
}

// ── reads ──────────────────────────────────────────────────────────
function personFromAuthor(a: any) {
  if (!a) return undefined;
  return {
    name: a.display_name || a.username || 'Member',
    handle: '@' + (a.username || ''),
    avatar: a.avatar_url || '',
  };
}

export function reviewRowToCard(row: any) {
  return {
    _id: row.id,
    authorId: row.author_id,
    reviewer: personFromAuthor(row.author),
    product: row.product_name,
    productUrl: row.product_url || '',
    contentLink: row.content_link || '',
    size: row.size_value || row.size_other || '',
    brand: row.brand_name || '',
    rating: ratingAverage(row),
    excerpt: row.body,
    measurements: row.measurements_snapshot || {},
    hideMeasurements: !!row.hide_measurements,
    recommend: row.recommend,
    created_at: row.created_at,
  };
}

export function inquiryRowToCard(row: any) {
  return {
    _id: row.id,
    authorId: row.author_id,
    asker: personFromAuthor(row.author),
    product: row.product_name,
    productUrl: row.product_url || '',
    size: row.size_value || row.size_other || '',
    brand: row.brand_name || '',
    image: row.product_image_url || '',
    measurements: row.measurements_snapshot || {},
    hideMeasurements: !!row.hide_measurements,
    question: row.body,
    responses: [],
    status: row.status === 'answered' ? 'Answered' : 'Awaiting response',
    replies: 0,
    created_at: row.created_at,
  };
}

const REVIEW_SELECT = '*, author:profiles!author_id(username, display_name, avatar_url)';
const INQUIRY_SELECT = '*, author:profiles!author_id(username, display_name, avatar_url)';

// media has a polymorphic parent (no FK to embed), so fetch it in one batch and
// attach the first image + an "extra" count to each card.
async function attachReviewMedia(sb: SupabaseClient, cards: any[]) {
  const ids = cards.map((c) => c._id).filter(Boolean);
  if (!ids.length) return cards;
  const { data } = await sb
    .from('media')
    .select('parent_id, url, kind, position, poster_url')
    .eq('parent_type', 'review')
    .in('parent_id', ids)
    .order('position', { ascending: true });
  const byId: Record<string, any[]> = {};
  (data || []).forEach((m: any) => { (byId[m.parent_id] = byId[m.parent_id] || []).push(m); });
  return cards.map((c) => {
    const ms = byId[c._id] || [];
    // Prefer a real photo for the thumbnail; otherwise a video's chosen poster.
    const firstImage = ms.find((m: any) => m.kind === 'image');
    const firstPoster = ms.find((m: any) => m.poster_url)?.poster_url;
    const thumb = firstImage?.url || firstPoster || ms[0]?.url;
    return { ...c, image: thumb || c.image, extraCount: ms.length > 1 ? ms.length - 1 : undefined };
  });
}

// Like + comment counts for a batch of review cards, keyed by review id.
async function reviewStatsById(sb: SupabaseClient, cards: any[]): Promise<Record<string, { likes: number; comments: number }>> {
  const ids = cards.map((c) => c._id).filter(Boolean);
  if (!ids.length) return {};
  const [rx, cm] = await Promise.all([
    loadReactions(sb, undefined, 'review', ids),
    sb.from('review_comments').select('review_id').in('review_id', ids),
  ]);
  const cc: Record<string, number> = {};
  ((cm as any).data || []).forEach((r: any) => { cc[r.review_id] = (cc[r.review_id] || 0) + 1; });
  const out: Record<string, { likes: number; comments: number }> = {};
  for (const c of cards) out[c._id] = { likes: rx.counts[c._id] || 0, comments: cc[c._id] || 0 };
  return out;
}

async function enrichReviewCards(sb: SupabaseClient, cards: any[], viewerId?: string) {
  // Media and stats are independent, so fetch them in parallel instead of
  // chaining (media → stats → matches was three serial network waves). Matches
  // still run last since they depend on the deduped author set.
  const [withMedia, statsById] = await Promise.all([
    attachReviewMedia(sb, cards),
    reviewStatsById(sb, cards),
  ]);
  const withStats = withMedia.map((c: any) => ({ ...c, ...(statsById[c._id] || { likes: 0, comments: 0 }) }));
  return attachMatches(sb, viewerId, withStats);
}

// Suede Match (proximity + confidence) between the viewer and one other member.
// Uses the security-definer suede_match function, so the other member's raw
// measurements are never exposed.
export async function loadMatch(sb: SupabaseClient, viewerId: string, otherId: string) {
  if (!viewerId || !otherId || viewerId === otherId) return null;
  try {
    const { data } = await sb.rpc('suede_match', { viewer: viewerId, other: otherId });
    const row = Array.isArray(data) ? data[0] : data;
    return row && row.score != null ? { score: row.score as number, confidence: row.confidence as string } : null;
  } catch { return null; }
}

// Suede Match for many members in ONE call (batch RPC), keyed by member id.
// Replaces the old N+1 pattern of one suede_match RPC per member.
export async function loadMatchesMap(
  sb: SupabaseClient,
  viewerId: string | undefined,
  otherIds: string[],
): Promise<Record<string, { score: number; confidence: string }>> {
  const map: Record<string, { score: number; confidence: string }> = {};
  if (!viewerId) return map;
  const ids = Array.from(new Set(otherIds.filter((id) => id && id !== viewerId)));
  if (!ids.length) return map;
  try {
    const { data } = await sb.rpc('suede_match_many', { viewer: viewerId, others: ids });
    for (const row of (data || []) as any[]) {
      if (row && row.other && row.score != null) {
        map[row.other] = { score: row.score as number, confidence: row.confidence as string };
      }
    }
  } catch { /* ignore — everyone falls back to no match */ }
  return map;
}

// Attach each card's match for the viewer (deduped by author; self → null).
export async function attachMatches(sb: SupabaseClient, viewerId: string | undefined, cards: any[]) {
  if (!viewerId) return cards;
  const ids = cards.map((c) => c.authorId).filter((id) => id && id !== viewerId);
  const map = await loadMatchesMap(sb, viewerId, ids);
  return cards.map((c) => ({ ...c, match: c.authorId && c.authorId !== viewerId ? (map[c.authorId] || null) : null }));
}

// Count the community responses on each inquiry card so the feed shows a real
// "N Responses" instead of always 0. One query for the whole batch, tallied in
// JS (PostgREST has no group-count without an RPC).
export async function attachInquiryStats(sb: SupabaseClient, cards: any[]) {
  const ids = Array.from(new Set(cards.map((c) => c._id).filter(Boolean)));
  if (!ids.length) return cards;
  const { data } = await sb.from('inquiry_responses').select('inquiry_id').in('inquiry_id', ids);
  const counts: Record<string, number> = {};
  for (const r of (data || []) as any[]) counts[r.inquiry_id] = (counts[r.inquiry_id] || 0) + 1;
  return cards.map((c) => ({ ...c, responseCount: counts[c._id] || 0 }));
}

export async function loadReviewMedia(sb: SupabaseClient, reviewId: string): Promise<{ id: string; url: string; kind: string; position: number; poster?: string | null }[]> {
  const { data } = await sb
    .from('media')
    .select('id, url, kind, position, poster_url')
    .eq('parent_type', 'review')
    .eq('parent_id', reviewId)
    .order('position', { ascending: true });
  return (data || []).map((m: any) => ({ id: m.id, url: m.url, kind: m.kind, position: m.position, poster: m.poster_url }));
}

// Remove a media row (RLS restricts this to the parent review's author).
export async function deleteReviewMedia(sb: SupabaseClient, mediaId: string) {
  const { error } = await sb.from('media').delete().eq('id', mediaId);
  if (error) throw error;
}

// ── reactions (likes / helpful) ────────────────────────────────────
export type ReactionType = 'review' | 'review_comment' | 'inquiry_response';

// Counts per entity + which the current user has reacted to, for a batch of ids.
export async function loadReactions(sb: SupabaseClient, userId: string | undefined, entityType: ReactionType, ids: string[]) {
  const clean = ids.filter(Boolean);
  if (!clean.length) return { counts: {} as Record<string, number>, mine: new Set<string>() };
  const { data } = await sb.from('reactions').select('entity_id, user_id').eq('entity_type', entityType).in('entity_id', clean);
  const counts: Record<string, number> = {};
  const mine = new Set<string>();
  (data || []).forEach((r: any) => {
    counts[r.entity_id] = (counts[r.entity_id] || 0) + 1;
    if (userId && r.user_id === userId) mine.add(r.entity_id);
  });
  return { counts, mine };
}

export async function setReaction(sb: SupabaseClient, userId: string, entityType: ReactionType, entityId: string, on: boolean) {
  if (on) {
    const { error } = await sb.from('reactions').upsert(
      { user_id: userId, entity_type: entityType, entity_id: entityId },
      { onConflict: 'user_id,entity_type,entity_id' },
    );
    if (error) throw error;
  } else {
    const { error } = await sb.from('reactions').delete()
      .eq('user_id', userId).eq('entity_type', entityType).eq('entity_id', entityId);
    if (error) throw error;
  }
}

// ── brand directory (The Capsule + brand pages) ────────────────────
function mapBrand(b: any, s: any) {
  return {
    id: b.id,
    slug: b.slug,
    name: b.name,
    tagline: b.tagline || '',
    longBio: b.long_bio || '',
    founder: b.founder || '',
    founded: b.founded_year || '',
    location: b.location || '',
    social: b.social || ('@' + b.slug),
    shopUrl: b.shop_url || '',
    image: b.hero_image_url || '',
    hero: b.hero_image_url || '',
    is_capsule: b.is_capsule,
    status: b.status,
    // Prefer the denormalized counters on the brand row (0042); fall back to the
    // brand_stats view (s) when the migration hasn't been applied yet.
    rating: b.cached_rating_n > 0
      ? Math.round((Number(b.cached_rating_sum) / b.cached_rating_n) * 10) / 10
      : (s?.avg_rating != null ? Number(s.avg_rating) : 0),
    reviews: b.cached_review_count ?? (s?.review_count || 0),
    inquiries: b.cached_inquiry_count ?? (s?.inquiry_count || 0),
    followers: b.cached_follower_count ?? (s?.follower_count || 0),
    // Brand-level customer service (product-agnostic). serviceRating is null
    // until at least one member has rated the brand's service.
    serviceRating: s?.service_avg != null ? Number(s.service_avg) : null,
    serviceCount: s?.service_count || 0,
  };
}

export async function loadBrands(
  sb: SupabaseClient,
  opts: { capsuleOnly?: boolean; homeOnly?: boolean; withStats?: boolean } = {},
) {
  // brand_stats is a 4-table aggregate view (brands ⋈ reviews ⋈ inquiries ⋈
  // follows) that recomputes on every read and gets slower as engagement grows.
  // Only fetch it for views that actually display ratings/counts; callers that
  // just need names + images (e.g. the home marquee) pass withStats: false.
  const withStats = opts.withStats !== false;
  // Explicit column list (omits the heavy long_bio, which list views never show
  // — the detail page loads it via loadBrandByName). Includes the cached_*
  // counters; if those columns don't exist yet (0042 not applied), the query
  // errors and we fall back to select('*') so the brand_stats view still works.
  const COLS = 'id, slug, name, tagline, founder, founded_year, location, social, shop_url, hero_image_url, is_capsule, status, cached_rating_n, cached_rating_sum, cached_review_count, cached_inquiry_count, cached_follower_count';
  const runQuery = (cols: string) => {
    let q = sb.from('brands').select(cols);
    if (opts.capsuleOnly) q = q.eq('is_capsule', true);
    if (opts.homeOnly) q = q.eq('on_home', true);
    return q.order('name');
  };
  let { data: brands, error } = await runQuery(COLS);
  if (error) ({ data: brands } = await runQuery('*')); // cached_* / column missing → resilient

  const statsById: Record<string, any> = {};
  if (withStats && brands && brands.length) {
    const ids = brands.map((b: any) => b.id);
    // If the denormalized counters exist on the brand rows (0042 applied), skip
    // the brand_stats aggregate entirely — mapBrand reads them from the row.
    const hasCached = (brands[0] as any).cached_review_count !== undefined;
    const [statsRes, svc] = await Promise.all([
      hasCached ? Promise.resolve({ data: [] as any[] }) : sb.from('brand_stats').select('*').in('id', ids),
      sb.rpc('brand_service_stats', { ids }),
    ]);
    ((statsRes as any).data || []).forEach((s: any) => { statsById[s.id] = { ...s }; });
    if (!svc.error) {
      for (const row of (svc.data || []) as any[]) {
        statsById[row.brand_id] = { ...(statsById[row.brand_id] || { id: row.brand_id }), service_avg: row.avg, service_count: row.count };
      }
    }
  }
  return (brands || []).map((b: any) => mapBrand(b, statsById[b.id]));
}

// Capsule brands flagged to also appear on the home-page marquee. Resilient:
// if the on_home column isn't present yet (migration 0034 not applied), returns
// [] rather than throwing, so the home page falls back to its curated list.
// The marquee shows only name + cutout, so it skips the expensive brand_stats.
export async function loadHomeBrands(sb: SupabaseClient) {
  try {
    const brands = await loadBrands(sb, { homeOnly: true, withStats: false });
    return brands.filter((b: any) => b.image);
  } catch {
    return [];
  }
}

// ── brand-level customer service rating (product-agnostic) ─────────
// The viewer's own service rating for a brand (0/undefined = not yet rated).
export async function loadMyBrandServiceRating(sb: SupabaseClient, userId: string, brandId: string): Promise<number | null> {
  if (!userId || !brandId) return null;
  const { data } = await sb.from('brand_service_ratings').select('rating').eq('user_id', userId).eq('brand_id', brandId).maybeSingle();
  return data ? Number((data as any).rating) : null;
}

// Set (or clear, when rating is 0/null) the viewer's brand customer-service rating.
export async function setBrandServiceRating(sb: SupabaseClient, userId: string, brandId: string, rating: number | null) {
  if (!userId || !brandId) return;
  if (!rating) {
    const { error } = await sb.from('brand_service_ratings').delete().eq('user_id', userId).eq('brand_id', brandId);
    if (error) throw error;
    return;
  }
  const { error } = await sb.from('brand_service_ratings').upsert(
    { user_id: userId, brand_id: brandId, rating: Math.max(1, Math.min(5, Math.round(rating))), updated_at: new Date().toISOString() },
    { onConflict: 'user_id,brand_id' },
  );
  if (error) throw error;
}

// Aggregate service score for one brand (avg + count), privacy-preserving RPC.
export async function loadBrandServiceStats(sb: SupabaseClient, brandId: string): Promise<{ avg: number | null; count: number }> {
  if (!brandId) return { avg: null, count: 0 };
  const { data, error } = await sb.rpc('brand_service_stats', { ids: [brandId] });
  if (error || !data || !(data as any[]).length) return { avg: null, count: 0 };
  const row = (data as any[])[0];
  return { avg: row.avg != null ? Number(row.avg) : null, count: Number(row.count) || 0 };
}

// A brand's uploaded documents (public read) for the back of the brand card.
export async function loadBrandDocs(sb: SupabaseClient, brandId: string) {
  if (!brandId) return [];
  const { data } = await sb.from('brand_documents').select('id, label, url').eq('brand_id', brandId).order('position').order('created_at');
  return (data || []) as { id: string; label: string; url: string }[];
}

// Full brand record by slug — used to load a brand on a direct /brand/<slug> visit.
export async function loadBrandBySlug(sb: SupabaseClient, slug: string) {
  const s = (slug || '').trim();
  if (!s) return null;
  const { data } = await sb.from('brands').select('*').eq('slug', s).limit(1).maybeSingle();
  return data ? mapBrand(data, null) : null;
}

// Full brand record by name — used to complete the brand page when we only
// arrived with a name (e.g. clicking a brand on a review/inquiry card).
export async function loadBrandByName(sb: SupabaseClient, name: string) {
  const n = (name || '').trim();
  if (!n) return null;
  const { data } = await sb.from('brands').select('*').ilike('name', n).limit(1).maybeSingle();
  return data ? mapBrand(data, null) : null;
}

// ── follows (brands + members) ─────────────────────────────────────
async function count(sb: SupabaseClient, table: string, col: string, value: string) {
  const { count: n } = await sb.from(table).select('*', { count: 'exact', head: true }).eq(col, value);
  return n || 0;
}

export async function isFollowingBrand(sb: SupabaseClient, userId: string, brandId: string) {
  const { data } = await sb.from('brand_follows').select('brand_id').eq('user_id', userId).eq('brand_id', brandId).maybeSingle();
  return !!data;
}
export async function setBrandFollow(sb: SupabaseClient, userId: string, brandId: string, on: boolean) {
  if (on) {
    const { error } = await sb.from('brand_follows').upsert({ user_id: userId, brand_id: brandId }, { onConflict: 'user_id,brand_id' });
    if (error) throw error;
  } else {
    const { error } = await sb.from('brand_follows').delete().eq('user_id', userId).eq('brand_id', brandId);
    if (error) throw error;
  }
}
export const brandFollowerCount = (sb: SupabaseClient, brandId: string) => count(sb, 'brand_follows', 'brand_id', brandId);
export const countFollowedBrands = (sb: SupabaseClient, userId: string) => count(sb, 'brand_follows', 'user_id', userId);

// Names of the brands a member follows (for the Capsule Feed + Brands list).
export async function loadFollowedBrandNames(sb: SupabaseClient, userId: string): Promise<string[]> {
  const { data } = await sb.from('brand_follows').select('brands(name)').eq('user_id', userId);
  return (data || []).map((r: any) => r.brands?.name).filter(Boolean);
}

// Ids of the brands a member follows (for the Capsule directory follow toggles).
export async function loadFollowedBrandIds(sb: SupabaseClient, userId: string): Promise<string[]> {
  const { data } = await sb.from('brand_follows').select('brand_id').eq('user_id', userId);
  return (data || []).map((r: any) => r.brand_id).filter(Boolean);
}

// Ids of the members this user follows — for the Collective Feed (their reviews
// and inquiries).
export async function loadFollowingMemberIds(sb: SupabaseClient, userId: string): Promise<string[]> {
  const { data } = await sb.from('member_follows').select('followee_id').eq('follower_id', userId);
  return (data || []).map((r: any) => r.followee_id).filter(Boolean);
}

export async function isFollowingMember(sb: SupabaseClient, followerId: string, followeeId: string) {
  const { data } = await sb.from('member_follows').select('followee_id').eq('follower_id', followerId).eq('followee_id', followeeId).maybeSingle();
  return !!data;
}
export async function setMemberFollow(sb: SupabaseClient, followerId: string, followeeId: string, on: boolean) {
  if (on) {
    const { error } = await sb.from('member_follows').upsert({ follower_id: followerId, followee_id: followeeId }, { onConflict: 'follower_id,followee_id' });
    if (error) throw error;
  } else {
    const { error } = await sb.from('member_follows').delete().eq('follower_id', followerId).eq('followee_id', followeeId);
    if (error) throw error;
  }
}
export const memberFollowerCount = (sb: SupabaseClient, userId: string) => count(sb, 'member_follows', 'followee_id', userId);
const memberFollowingCount = (sb: SupabaseClient, userId: string) => count(sb, 'member_follows', 'follower_id', userId);

// The members who follow this user — for the "Your Followers" list. Embeds the
// follower's profile (member_follows.follower_id → profiles) and batches in each
// one's published-review count.
export async function loadMemberFollowers(sb: SupabaseClient, userId: string, limit = 200) {
  const { data } = await sb.from('member_follows')
    .select('created_at, follower:profiles!follower_id(id, username, display_name, avatar_url, bio)')
    .eq('followee_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  const people = (data || []).map((r: any) => r.follower).filter(Boolean);
  const ids = people.map((p: any) => p.id);
  const rc: Record<string, number> = {};
  if (ids.length) {
    const { data: revs } = await sb.from('reviews').select('author_id').in('author_id', ids);
    for (const r of (revs || []) as any[]) rc[r.author_id] = (rc[r.author_id] || 0) + 1;
  }
  return people.map((p: any) => ({
    id: p.id,
    name: p.display_name || p.username || 'Member',
    handle: p.username ? '@' + p.username : '',
    avatar: p.avatar_url || '',
    bio: p.bio || '',
    reviews: rc[p.id] || 0,
  }));
}

// ── member directory (The Collective + member profiles) ────────────
function measurementsDisplay(m: any) {
  if (!m) return {};
  return {
    height: inchesToHeight(m.height_in) || undefined,
    bust: inchesDisplay(m.bust_in) || undefined,
    waist: inchesDisplay(m.waist_in) || undefined,
    hips: inchesDisplay(m.hips_in) || undefined,
    inseam: inchesDisplay(m.inseam_in) || undefined,
    shoulder: inchesDisplay(m.shoulder_in) || undefined,
    arm: inchesDisplay(m.arm_in) || undefined,
    torso: inchesDisplay(m.torso_in) || undefined,
    usual_sizes: m.usual_sizes || {},
  };
}
async function memberMeasurements(sb: SupabaseClient, memberId: string) {
  try {
    const { data } = await sb.rpc('member_measurements', { uid: memberId });
    return Array.isArray(data) ? data[0] : data;
  } catch { return null; }
}

// The Collective directory: only COMPLETE profiles (name + avatar + bio +
// core measurements), via a security-definer function so a member's
// measurements can be checked without exposing them. Falls back to the plain
// profiles query if the 0007 function isn't applied yet.
export async function loadCollectiveMembers(sb: SupabaseClient, viewerId?: string, limit = 60) {
  let rows: any[] | null = null;
  const rpc = await sb.rpc('collective_members');
  if (!rpc.error) {
    rows = rpc.data as any[];
  } else {
    const { data } = await sb
      .from('profiles')
      .select('id, username, display_name, avatar_url, bio')
      .eq('show_in_collective', true)
      .limit(limit);
    rows = data as any[];
  }
  let members = (rows || []).filter((p: any) => p.id !== viewerId).slice(0, limit);
  // viewer's follow set + match per member
  let followingSet = new Set<string>();
  if (viewerId) {
    const { data: f } = await sb.from('member_follows').select('followee_id').eq('follower_id', viewerId);
    followingSet = new Set((f || []).map((r: any) => r.followee_id));
  }
  // One batch call for every member's match, instead of one RPC per member.
  const matchMap = await loadMatchesMap(sb, viewerId, members.map((p: any) => p.id));
  return members.map((p: any) => ({
    id: p.id,
    name: p.display_name || p.username,
    handle: '@' + p.username,
    avatar: p.avatar_url || '',
    bio: p.bio || '',
    following: followingSet.has(p.id),
    match: viewerId ? (matchMap[p.id] || null) : null,
    // Card footer + measurement spec (0033). The RPC returns measurements only
    // when the member made them public; the plain-profiles fallback omits them.
    measurements: measurementsDisplay({
      height_in: p.height_in, bust_in: p.bust_in, waist_in: p.waist_in, hips_in: p.hips_in,
    }),
    stats: {
      reviews: Number(p.reviews_count ?? 0),
      inquiries: Number(p.inquiries_count ?? 0),
      followers: Number(p.followers_count ?? 0),
    },
  }));
}

export async function loadMemberProfile(sb: SupabaseClient, memberId: string, viewerId?: string) {
  const [{ data: p }, followers, following, revCount, inqCount, meas, match] = await Promise.all([
    sb.from('profiles').select('id, username, display_name, avatar_url, bio, instagram, tiktok, website').eq('id', memberId).maybeSingle(),
    memberFollowerCount(sb, memberId),
    memberFollowingCount(sb, memberId),
    count(sb, 'reviews', 'author_id', memberId),
    count(sb, 'inquiries', 'author_id', memberId),
    memberMeasurements(sb, memberId),
    viewerId ? loadMatch(sb, viewerId, memberId) : Promise.resolve(null),
  ]);
  if (!p) return null;
  const prof = p as any;
  return {
    id: prof.id,
    name: prof.display_name || prof.username,
    handle: '@' + prof.username,
    avatar: prof.avatar_url || '',
    bio: prof.bio || '',
    social: prof.instagram || prof.tiktok || ('@' + prof.username),
    instagram: prof.instagram, tiktok: prof.tiktok, website: prof.website,
    measurements: measurementsDisplay(meas),
    match,
    followers: String(followers),
    followingCount: String(following),
    reviews: String(revCount),
    inquiries: String(inqCount),
  };
}

export async function loadMemberReviews(sb: SupabaseClient, memberId: string, viewerId?: string) {
  const { data } = await sb.from('reviews').select(REVIEW_SELECT).eq('author_id', memberId).eq('status', 'published').order('created_at', { ascending: false });
  return enrichReviewCards(sb, (data || []).map(reviewRowToCard), viewerId);
}
export async function loadMemberInquiries(sb: SupabaseClient, memberId: string, viewerId?: string) {
  const { data } = await sb.from('inquiries').select(INQUIRY_SELECT).eq('author_id', memberId).neq('status', 'removed').order('created_at', { ascending: false });
  return attachInquiryStats(sb, await attachMatches(sb, viewerId, (data || []).map(inquiryRowToCard)));
}

export async function loadUserReviews(sb: SupabaseClient, userId: string) {
  const { data } = await sb
    .from('reviews')
    .select(REVIEW_SELECT)
    .eq('author_id', userId)
    .neq('status', 'removed')
    .order('created_at', { ascending: false });
  return enrichReviewCards(sb, (data || []).map(reviewRowToCard));
}

export async function loadUserInquiries(sb: SupabaseClient, userId: string) {
  const { data } = await sb
    .from('inquiries')
    .select(INQUIRY_SELECT)
    .eq('author_id', userId)
    .neq('status', 'removed')
    .order('created_at', { ascending: false });
  return attachInquiryStats(sb, (data || []).map(inquiryRowToCard));
}

// Community-wide published feed (The Lookbook). viewerId enables Suede Match.
export async function loadPublishedReviews(sb: SupabaseClient, viewerId?: string, limit = 48) {
  const { data } = await sb
    .from('reviews')
    .select(REVIEW_SELECT)
    .eq('status', 'published')
    .eq('lookbook_hidden', false) // QC: admin-hidden reviews stay off the Lookbook/feeds
    .order('created_at', { ascending: false })
    .limit(limit);
  return enrichReviewCards(sb, (data || []).map(reviewRowToCard), viewerId);
}

export async function loadPublishedInquiries(sb: SupabaseClient, viewerId?: string, limit = 48) {
  const { data } = await sb
    .from('inquiries')
    .select(INQUIRY_SELECT)
    .neq('status', 'removed')
    .order('created_at', { ascending: false })
    .limit(limit);
  return attachInquiryStats(sb, await attachMatches(sb, viewerId, (data || []).map(inquiryRowToCard)));
}

// Reviews / inquiries for a single brand (matched by id or free-text name).
export async function loadBrandReviews(sb: SupabaseClient, brandName: string, viewerId?: string, brandId?: string | null) {
  const id = brandId ?? (await resolveBrandId(sb, brandName));
  let q = sb.from('reviews').select(REVIEW_SELECT).eq('status', 'published');
  q = id ? q.or(`brand_id.eq.${id},brand_name.ilike.${pgrstQuote(brandName)}`) : q.ilike('brand_name', brandName);
  // Bound the feed so a brand with many reviews (e.g. a popular one) doesn't load
  // and enrich its entire history on every page open.
  const { data } = await q.order('created_at', { ascending: false }).limit(48);
  return enrichReviewCards(sb, (data || []).map(reviewRowToCard), viewerId);
}

export async function loadBrandInquiries(sb: SupabaseClient, brandName: string, viewerId?: string, brandId?: string | null) {
  const id = brandId ?? (await resolveBrandId(sb, brandName));
  let q = sb.from('inquiries').select(INQUIRY_SELECT).neq('status', 'removed');
  q = id ? q.or(`brand_id.eq.${id},brand_name.ilike.${pgrstQuote(brandName)}`) : q.ilike('brand_name', brandName);
  const { data } = await q.order('created_at', { ascending: false }).limit(48);
  return attachInquiryStats(sb, await attachMatches(sb, viewerId, (data || []).map(inquiryRowToCard)));
}

// Distinct product names already seen for a brand (across its reviews and
// inquiries) — powers the "Search Existing" product picker on the review form.
export type BrandProduct = { name: string; image: string | null };
export async function loadBrandProducts(sb: SupabaseClient, brandName: string, brandId?: string | null): Promise<BrandProduct[]> {
  if (!brandName?.trim() && !brandId) return [];
  const id = brandId ?? (await resolveBrandId(sb, brandName));
  const nameF = pgrstQuote(brandName);
  const cols = 'product_name, product_image_url';
  const [rev, inq] = await Promise.all([
    id ? sb.from('reviews').select(cols).eq('status', 'published').or(`brand_id.eq.${id},brand_name.ilike.${nameF}`)
       : sb.from('reviews').select(cols).eq('status', 'published').ilike('brand_name', brandName),
    id ? sb.from('inquiries').select(cols).neq('status', 'removed').or(`brand_id.eq.${id},brand_name.ilike.${nameF}`)
       : sb.from('inquiries').select(cols).neq('status', 'removed').ilike('brand_name', brandName),
  ]);
  // Dedupe by product name; keep the first image we find for each.
  const byName = new Map<string, string | null>();
  for (const row of [...(rev.data || []), ...(inq.data || [])]) {
    const n = (row as any).product_name?.trim();
    if (!n) continue;
    const img = (row as any).product_image_url || null;
    if (!byName.has(n)) byName.set(n, img);
    else if (!byName.get(n) && img) byName.set(n, img);
  }
  return Array.from(byName, ([name, image]) => ({ name, image })).sort((a, b) => a.name.localeCompare(b.name));
}

// ── detail pages ───────────────────────────────────────────────────
export function formatDate(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString(undefined, { day: '2-digit', month: 'long', year: 'numeric' });
  } catch { return ''; }
}

export function relativeTime(iso?: string): string {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (s < 60) return 'Just now';
  const m = Math.floor(s / 60); if (m < 60) return `${m} minute${m > 1 ? 's' : ''} ago`;
  const h = Math.floor(m / 60); if (h < 24) return `${h} hour${h > 1 ? 's' : ''} ago`;
  const d = Math.floor(h / 24); if (d < 7) return `${d} day${d > 1 ? 's' : ''} ago`;
  return formatDate(iso);
}

export async function loadReviewById(sb: SupabaseClient, id: string) {
  // A soft-deleted review (status 'removed') must not resolve — even for its
  // author, and even when reached directly from a stale link or notification.
  const { data } = await sb.from('reviews').select(REVIEW_SELECT).eq('id', id).neq('status', 'removed').maybeSingle();
  return data as any;
}

export async function loadInquiryById(sb: SupabaseClient, id: string) {
  const { data } = await sb.from('inquiries').select(INQUIRY_SELECT).eq('id', id).neq('status', 'removed').maybeSingle();
  return data as any;
}

// Comments / responses (public read). Author measurements aren't readable by
// other members (owner-only RLS), so responder specs are left blank.
export async function loadReviewComments(sb: SupabaseClient, reviewId: string) {
  const COLS = 'id, body, created_at, author:profiles!author_id(username, display_name, avatar_url)';
  let resp: any = await sb
    .from('review_comments')
    .select(COLS + ', brand:brands!brand_id(name)')
    .eq('review_id', reviewId)
    .order('created_at', { ascending: false });
  if (resp.error) {
    // brand join unavailable (e.g. migration 0029 not applied yet) — never let
    // that hide the comments; retry without the brand attribution.
    resp = await sb.from('review_comments').select(COLS).eq('review_id', reviewId).order('created_at', { ascending: false });
  }
  return ((resp.data || []) as any[]).map((c: any) => ({
    id: c.id,
    avatar: c.author?.avatar_url || '',
    name: c.author?.display_name || c.author?.username || 'Member',
    onBehalfOf: c.brand?.name || '',
    when: relativeTime(c.created_at),
    body: c.body,
    likes: 0,
  }));
}

// A cited review, joined onto an inquiry response, shaped for the embedded
// preview card (and carrying _id so a click can open the full review).
const RESPONSE_SELECT_NOBRAND =
  'id, body, created_at, review_id, author:profiles!author_id(username, display_name, avatar_url), ' +
  'review:reviews!review_id(id, author_id, brand_name, product_name, product_url, size_value, size_other, ' +
  'body, recommend, rating_sizing, rating_material, rating_value, rating_photos, rating_service)';
const RESPONSE_SELECT =
  'id, body, created_at, review_id, author:profiles!author_id(username, display_name, avatar_url), ' +
  'brand:brands!brand_id(name), ' +
  'review:reviews!review_id(id, author_id, brand_name, product_name, product_url, size_value, size_other, ' +
  'body, recommend, rating_sizing, rating_material, rating_value, rating_photos, rating_service)';

function citedReview(row: any) {
  const rv = row.review;
  if (!rv || !rv.id) return null;
  return {
    _id: rv.id,
    brand: rv.brand_name || '',
    product: rv.product_name || '',
    size: rv.size_value || rv.size_other || '',
    rating: ratingAverage(rv),
    recommend: rv.recommend,
    excerpt: rv.body || '',
  };
}

function responseRowToCard(c: any) {
  return {
    id: c.id,
    avatar: c.author?.avatar_url || '',
    name: c.author?.display_name || c.author?.username || 'Member',
    onBehalfOf: c.brand?.name || '',
    specs: '',
    when: relativeTime(c.created_at),
    body: c.body,
    review: citedReview(c),
    likes: 0,
  };
}

export async function loadInquiryResponses(sb: SupabaseClient, inquiryId: string) {
  let resp: any = await sb
    .from('inquiry_responses')
    .select(RESPONSE_SELECT)
    .eq('inquiry_id', inquiryId)
    .order('created_at', { ascending: true });
  if (resp.error) {
    // brand join unavailable (migration lag) — retry without it so responses load.
    resp = await sb.from('inquiry_responses').select(RESPONSE_SELECT_NOBRAND).eq('inquiry_id', inquiryId).order('created_at', { ascending: true });
  }
  return ((resp.data || []) as any[]).map(responseRowToCard);
}

export async function postReviewComment(sb: SupabaseClient, userId: string, reviewId: string, body: string, brandId?: string | null) {
  const COLS = 'id, body, created_at, author:profiles!author_id(username, display_name, avatar_url)';
  let resp: any = await sb
    .from('review_comments')
    .insert({ review_id: reviewId, author_id: userId, body: body.trim(), brand_id: brandId || null })
    .select(COLS + ', brand:brands!brand_id(name)')
    .single();
  if (resp.error) {
    // brand_id column not present yet (migration lag) — still save the comment.
    resp = await sb.from('review_comments').insert({ review_id: reviewId, author_id: userId, body: body.trim() }).select(COLS).single();
  }
  if (resp.error) throw resp.error;
  const c = resp.data as any;
  return { id: c.id, avatar: c.author?.avatar_url || '', name: c.author?.display_name || c.author?.username || 'You', onBehalfOf: c.brand?.name || '', when: relativeTime(c.created_at), body: c.body, likes: 0 };
}

export async function postInquiryResponse(sb: SupabaseClient, userId: string, inquiryId: string, body: string, reviewId?: string | null, brandId?: string | null) {
  let resp: any = await sb
    .from('inquiry_responses')
    .insert({ inquiry_id: inquiryId, author_id: userId, body: body.trim(), review_id: reviewId || null, brand_id: brandId || null })
    .select(RESPONSE_SELECT)
    .single();
  if (resp.error) {
    // brand_id column not present yet (migration lag) — still save the response.
    resp = await sb.from('inquiry_responses').insert({ inquiry_id: inquiryId, author_id: userId, body: body.trim(), review_id: reviewId || null }).select(RESPONSE_SELECT_NOBRAND).single();
  }
  if (resp.error) throw resp.error;
  const card = responseRowToCard(resp.data as any);
  return { ...card, name: card.name === 'Member' ? 'You' : card.name };
}

// ── notifications ──────────────────────────────────────────────────
// Rows are written by database triggers (0006). Here we read them for the
// recipient and shape them for NotificationsScreen / the bell badge.
const NOTIF_SELECT = 'id, type, actor_id, entity_type, entity_id, data, read_at, created_at, actor:profiles!actor_id(username, display_name, avatar_url)';

function notifRowToItem(row: any) {
  const actor = row.actor
    ? { name: row.actor.display_name || row.actor.username || 'Member', avatar: row.actor.avatar_url || '' }
    : null;
  const d = row.data || {};
  const label = d.product ? (d.brand ? `${d.brand} — ${d.product}` : d.product) : undefined;
  let icon = 'bell', text = '', target: string | undefined, detail: string | undefined;
  switch (row.type) {
    case 'follow':
      icon = 'user-plus'; text = 'started following you'; break;
    case 'review_comment':
      icon = 'message'; text = 'commented on your review of'; target = label;
      detail = d.body ? `“${d.body}”` : undefined; break;
    case 'inquiry_response':
      icon = 'message'; text = 'responded to your inquiry about'; target = label;
      detail = d.body ? `“${d.body}”` : undefined; break;
    case 'reaction':
      icon = 'heart';
      text = d.target === 'review_comment' ? 'liked your comment on'
        : d.target === 'inquiry_response' ? 'liked your response about'
        : 'liked your review of';
      target = label; break;
    default:
      text = 'sent you an update';
  }
  return {
    id: row.id, actor, icon, text, target, detail,
    time: relativeTime(row.created_at), unread: !row.read_at,
    entityType: row.entity_type, entityId: row.entity_id,
  };
}

export async function loadNotifications(sb: SupabaseClient, userId: string, limit = 50) {
  const { data } = await sb
    .from('notifications')
    .select(NOTIF_SELECT)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  return (data || []).map(notifRowToItem);
}

export async function unreadNotificationCount(sb: SupabaseClient, userId: string) {
  const { count: n } = await sb
    .from('notifications')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .is('read_at', null);
  return n || 0;
}

export async function markNotificationsRead(sb: SupabaseClient, userId: string) {
  await sb
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('user_id', userId)
    .is('read_at', null);
}

// ── intake forms ───────────────────────────────────────────────────
// All three tables allow anyone to insert (RLS: with check (true)); admins
// read them from the dashboard. submitted_by is stamped when a member is
// signed in, otherwise null.
export async function submitBrandApplication(sb: SupabaseClient, p: {
  brandName: string; website?: string; email: string; location?: string;
  ownership?: string; ownershipOther?: string; foundingYear?: string; pitch: string;
}, userId?: string) {
  const { error } = await sb.from('brand_applications').insert({
    brand_name: p.brandName.trim(),
    website: p.website?.trim() || null,
    email: p.email.trim(),
    location: p.location?.trim() || null,
    ownership: p.ownership || null,
    ownership_other: p.ownershipOther?.trim() || null,
    founding_year: p.foundingYear?.trim() || null,
    pitch: p.pitch.trim(),
    submitted_by: userId || null,
  });
  if (error) throw error;
}

// Host of a URL or bare domain, minus a leading "www." — for comparing a
// claimant's work-email domain against the brand's site.
function hostOf(raw?: string | null): string {
  let s = (raw || '').trim().toLowerCase();
  if (!s) return '';
  if (!/^https?:\/\//.test(s)) s = 'https://' + s;
  try { return new URL(s).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// A "claim your brand" request. We flag whether the work-email domain matches
// the brand's site (an easy-approve signal); actual ownership is granted later
// from the admin dashboard. Returns the match result so the UI can reflect it.
export async function submitBrandClaim(sb: SupabaseClient, p: {
  brandId?: string | null; brandName: string; claimantName: string; role?: string;
  workEmail: string; instagram?: string; note?: string; shopUrl?: string | null;
}, userId?: string) {
  const emailDomain = (p.workEmail.split('@')[1] || '').trim().toLowerCase();
  const brandHost = hostOf(p.shopUrl);
  const domainMatch = !!emailDomain && !!brandHost &&
    (emailDomain === brandHost || brandHost.endsWith('.' + emailDomain) || emailDomain.endsWith('.' + brandHost));
  const { error } = await sb.from('brand_claims').insert({
    brand_id: p.brandId || null,
    brand_name: p.brandName.trim(),
    claimant_name: p.claimantName.trim(),
    role: p.role?.trim() || null,
    work_email: p.workEmail.trim(),
    instagram: p.instagram?.trim() || null,
    note: p.note?.trim() || null,
    domain_match: domainMatch,
    user_id: userId || null,
  });
  if (error) throw error;
  return { domainMatch };
}

export async function submitBrandSuggestion(sb: SupabaseClient, p: {
  name: string; url?: string; why?: string;
}, userId?: string) {
  const { error } = await sb.from('brand_suggestions').insert({
    name: p.name.trim(),
    url: p.url?.trim() || null,
    why: p.why?.trim() || null,
    submitted_by: userId || null,
  });
  if (error) throw error;
}

export async function subscribeNewsletter(sb: SupabaseClient, email: string) {
  const e = email.trim().toLowerCase();
  // Idempotent: a repeat sign-up is a no-op, not an error.
  const { error } = await sb
    .from('newsletter_subscribers')
    .upsert({ email: e }, { onConflict: 'email', ignoreDuplicates: true });
  if (error) throw error;
}

// Improvement suggestion from the footer mini-form. Open to guests and members.
export async function submitFeedback(sb: SupabaseClient, message: string, email?: string, userId?: string) {
  const msg = message.trim();
  if (!msg) throw new Error('Please enter a suggestion.');
  const { error } = await sb.from('feedback').insert({
    message: msg,
    email: email?.trim() || null,
    user_id: userId || null,
  });
  if (error) throw error;
}
