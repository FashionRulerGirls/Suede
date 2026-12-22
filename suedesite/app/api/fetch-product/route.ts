import { NextResponse } from 'next/server';
import dns from 'node:dns/promises';
import net from 'node:net';
import { createClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Cap how much of a remote page we'll pull into memory. Product metadata lives
// in the <head>; 2 MB is plenty and stops a hostile/huge page from exhausting
// the server.
const MAX_BYTES = 2 * 1024 * 1024;

/* Reads basic product metadata (name, image, brand, price) from a pasted
   product URL. Runs server-side so we can fetch cross-origin pages that the
   browser would otherwise block via CORS. Falls back gracefully when a page
   exposes no usable metadata. */

type Product = {
  title: string | null;
  image: string | null;
  brand: string | null;
  price: string | null;
  url: string;
};

// ── SSRF guard ──────────────────────────────────────────────────────────
// This endpoint fetches a user-supplied URL server-side, so it must refuse to
// reach internal/loopback/link-local hosts (e.g. cloud metadata at
// 169.254.169.254, localhost, RFC1918 ranges) — directly or via a redirect.

class BlockedUrlError extends Error {}

// Read a response body up to maxBytes, then stop. Guards against pages with no
// (or a lying) content-length that would otherwise stream unbounded via .text().
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = Number(res.headers.get('content-length') || 0);
  if (lenHeader && lenHeader > maxBytes) throw new BlockedUrlError('response too large');
  const body = res.body;
  if (!body) return (await res.text()).slice(0, maxBytes);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > maxBytes) throw new BlockedUrlError('response too large');
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(concat(chunks));
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc * 256) + Number(o), 0) >>> 0;
}

// base/bits CIDR ranges that must never be fetched.
const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
];

function isPrivateV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

// Expand an IPv6 literal to its 8 16-bit groups, resolving "::" compression and
// any trailing dotted-quad (e.g. ::ffff:1.2.3.4). Returns null if malformed.
function expandV6(input: string): number[] | null {
  let a = input.toLowerCase().split('%')[0]; // drop zone id
  // Convert a trailing dotted IPv4 into two hex groups so ::ffff:1.2.3.4 and
  // ::ffff:a9fe:a9fe normalize to the SAME groups (the bug being fixed).
  const dotted = a.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) {
    const parts = dotted[1].split('.').map(Number);
    if (parts.some((n) => n > 255)) return null;
    const hi = (parts[0] << 8) | parts[1];
    const lo = (parts[2] << 8) | parts[3];
    a = a.slice(0, a.length - dotted[1].length) + hi.toString(16) + ':' + lo.toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  let groups: string[];
  if (tail === null) {
    groups = head;
    if (groups.length !== 8) return null;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null; // "::" must stand in for at least one group
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  const nums = groups.map((g) => parseInt(g || '0', 16));
  if (nums.length !== 8 || nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

const v4FromGroups = (hi: number, lo: number) =>
  `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

function isPrivateV6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true; // unparseable → refuse
  // :: (unspecified) and ::1 (loopback)
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96) — check the embedded v4
  const embeddedV4 =
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
  if (embeddedV4) return isPrivateV4(v4FromGroups(g[6], g[7]));
  const head = g[0];
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7  unique-local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((head & 0xff00) === 0xff00) return true; // ff00::/8  multicast
  return false;
}

function isBlockedIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateV4(ip);
  if (v === 6) return isPrivateV6(ip);
  return true; // unrecognisable → refuse
}

// Resolve the host and reject if ANY resolved address is non-public. (Bare IP
// literals are checked directly.) Note: a determined attacker could still
// DNS-rebind between this check and the fetch; this blocks the common cases.
async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  if (!host) throw new BlockedUrlError('empty host');
  const addrs = net.isIP(host)
    ? [{ address: host }]
    : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new BlockedUrlError('unresolved host');
  for (const { address } of addrs) {
    if (isBlockedIp(address)) throw new BlockedUrlError(`blocked address ${address}`);
  }
}

// Follow redirects manually so each hop's host is re-validated before we fetch
// it — `redirect: 'follow'` would let a public URL bounce to an internal one.
async function safeFetch(start: URL, signal: AbortSignal): Promise<Response> {
  let current = start;
  for (let hop = 0; hop < 5; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new BlockedUrlError('bad protocol');
    }
    await assertPublicHost(current.hostname);
    const res = await fetch(current.toString(), {
      signal,
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) return res;
    current = new URL(loc, current);
  }
  throw new BlockedUrlError('too many redirects');
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .trim();
}

// Pull a <meta> content value by property/name, order-independent.
function metaContent(html: string, key: string): string | null {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*\\bcontent=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+\\bcontent=["']([^"']*)["'][^>]*(?:property|name)=["']${key}["']`, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return decodeEntities(m[1]);
  }
  return null;
}

// Best-effort schema.org Product lookup from JSON-LD blocks.
function fromJsonLd(html: string): Partial<Product> {
  const out: Partial<Product> = {};
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of blocks) {
    const json = block.replace(/<script[^>]*>/i, '').replace(/<\/script>/i, '').trim();
    let data: any;
    try { data = JSON.parse(json); } catch { continue; }
    const nodes = Array.isArray(data) ? data : data['@graph'] ? data['@graph'] : [data];
    for (const node of nodes) {
      const type = node && node['@type'];
      const isProduct = type === 'Product' || (Array.isArray(type) && type.includes('Product'));
      if (!isProduct) continue;
      if (!out.title && typeof node.name === 'string') out.title = decodeEntities(node.name);
      if (!out.image) {
        const img = Array.isArray(node.image) ? node.image[0] : node.image;
        if (typeof img === 'string') out.image = img;
        else if (img && typeof img.url === 'string') out.image = img.url;
      }
      if (!out.brand) {
        const brand = node.brand;
        if (typeof brand === 'string') out.brand = decodeEntities(brand);
        else if (brand && typeof brand.name === 'string') out.brand = decodeEntities(brand.name);
      }
      if (!out.price) {
        const offers = Array.isArray(node.offers) ? node.offers[0] : node.offers;
        const price = offers && (offers.price ?? offers.lowPrice);
        const cur = offers && (offers.priceCurrency || '');
        if (price != null) out.price = `${cur ? cur + ' ' : ''}${price}`.trim();
      }
    }
  }
  return out;
}

export async function POST(req: Request) {
  // Signed-in members only: this endpoint fetches arbitrary user-supplied URLs
  // server-side, so gating it prevents anonymous abuse as a fetch proxy/scanner.
  // (Only members create reviews, which is the only caller.)
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, error: 'Please sign in first.' }, { status: 401 });
  }

  let body: any;
  try { body = await req.json(); } catch { body = {}; }
  const raw = (body?.url || '').toString().trim();

  if (!raw) {
    return NextResponse.json({ ok: false, error: 'Please paste a product link first.' }, { status: 400 });
  }

  let target: URL;
  try {
    target = new URL(raw);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('bad protocol');
  } catch {
    return NextResponse.json({ ok: false, error: "That doesn't look like a valid link. Include https://" }, { status: 400 });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  let html = '';
  try {
    const res = await safeFetch(target, controller.signal);
    if (!res.ok) {
      return NextResponse.json({ ok: false, error: `The site returned an error (${res.status}). Try entering details manually.` }, { status: 502 });
    }
    html = await readCapped(res, MAX_BYTES);
  } catch (e: any) {
    if (e instanceof BlockedUrlError) {
      return NextResponse.json({ ok: false, error: "That link isn't allowed. Please enter the details manually." }, { status: 400 });
    }
    const msg = e?.name === 'AbortError' ? 'The page took too long to respond.' : "Couldn't reach that link.";
    return NextResponse.json({ ok: false, error: `${msg} Try entering details manually.` }, { status: 502 });
    } finally {
    clearTimeout(timeout);
  }

  const ld = fromJsonLd(html);
  const titleTag = (() => {
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return m ? decodeEntities(m[1]) : null;
  })();

  const product: Product = {
    title: ld.title || metaContent(html, 'og:title') || metaContent(html, 'twitter:title') || titleTag,
    image: ld.image || metaContent(html, 'og:image') || metaContent(html, 'twitter:image'),
    brand: ld.brand || metaContent(html, 'og:site_name') || metaContent(html, 'product:brand'),
    price:
      ld.price ||
      metaContent(html, 'product:price:amount') ||
      metaContent(html, 'og:price:amount') ||
      null,
  url: target.toString(),
  };

  // Resolve a relative image URL against the page origin.
  if (product.image && !/^https?:\/\//i.test(product.image)) {
    try { product.image = new URL(product.image, target).toString(); } catch { product.image = null; }
  }

  if (!product.title && !product.image) {
    return NextResponse.json(
      { ok: false, error: "Couldn't read product details from this page. Please enter them manually." },
      { status: 200 },
    );
  }

  return NextResponse.json({ ok: true, product });
}
