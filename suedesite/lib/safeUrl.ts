/* Returns a URL only if it's a safe http(s) link, otherwise null.

   User-submitted URLs (brand suggestions, applications, brand documents) are
   inserted through anon-open policies and later rendered as `href`. React does
   NOT block `javascript:`/`data:` hrefs, so an attacker could plant
   `javascript:…` that runs in a viewer's (often an admin's) session on click.
   Every `href={userValue}` must pass through this. */
export function safeHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null; // not an absolute URL (relative/garbage) — don't link it
  }
}
