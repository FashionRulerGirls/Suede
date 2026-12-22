// Shared selection/navigation state, replacing the prototype's window.__* globals.
export const appState: Record<string, any> = {
  brand: null,
  member: null,
  inquiry: null,
  review: null,
  profileView: null,
  lookbookTab: null,
  capsuleDrop: null,
  reviewBrand: null,
  inquiryBrand: null,
  claimBrand: null,
  capsuleBrands: null, // cached Capsule directory so returning renders instantly
  lookbookReviews: null, lookbookInquiries: null, lookbookUser: undefined, // cached Lookbook feed (per viewer)
  collectiveMembers: null, collectiveUser: undefined, // cached Collective directory (per viewer)
  // Timestamps for the caches above — used to skip background revalidation on
  // rapid back-and-forth navigation (see CACHE_TTL_MS in the screens).
  capsuleBrandsAt: 0, lookbookAt: 0, collectiveAt: 0,
};

// How long a seeded cache is considered fresh enough to skip a refetch. Short
// enough that a just-submitted review/follow shows on the next real visit, long
// enough to absorb tab⇄card⇄back bounces that happen within seconds.
export const CACHE_TTL_MS = 20_000;
