import { z } from 'zod';
import { csvCell } from '../routes/marketing.js';

/** Pure helpers for the guest search (GET /api/guests): query parsing, MAC handling, cursors, CSV. */

export const guestStatusFilters = ['all', 'online', 'unverified', 'pending', 'failed', 'expired'] as const;
export type GuestStatusFilter = (typeof guestStatusFilters)[number];

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(new Date(`${v}T00:00:00`).getTime()));

/** Page size: the default of the API before the search (kept for older clients), and the most one page returns. */
export const GUEST_PAGE_DEFAULT = 100;
export const GUEST_PAGE_MAX = 500;

/**
 * `limit` as the API always took it: a larger number is cut to the maximum, a missing or unusable one
 * gives the default. Older clients send up to 500 and must never get a 400 for that.
 */
const pageSize = z.preprocess((v) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : typeof v === 'number' ? v : Number.NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), GUEST_PAGE_MAX) : GUEST_PAGE_DEFAULT;
}, z.number().int());

export const guestQuery = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(guestStatusFilters).default('all'),
  from: isoDate.optional(),
  to: isoDate.optional(),
  cursor: z.string().max(200).optional(),
  limit: pageSize,
  format: z.enum(['csv']).optional(),
});
export type GuestQuery = z.infer<typeof guestQuery>;

export const CSV_MAX_ROWS = 50_000;

/**
 * `total` is counted exactly up to this many matches; above it the count stops (`totalCapped`).
 * A broad search over a large history otherwise reads every matching row on each page.
 */
export const GUEST_TOTAL_CAP = 10_000;

/** A confirmation link is valid this long; the "awaiting confirmation" tile counts only these. */
export const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** Escapes LIKE wildcards so a guest's "%" or "_" is searched literally (default escape character \). */
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * What the free text matches. `text` is the lower-cased input as typed; `hex` is set when the input
 * looks like (a fragment of) a MAC address in any notation, as bare hex digits, because MACs are
 * searched without their colons.
 */
export function searchTerms(q: string | undefined): { text: string; hex: string | null } | null {
  const text = (q ?? '').replace(/[\u0000-\u001f]/g, '').trim().toLowerCase();
  if (!text) return null;
  // Only hex digits and the separators of the usual MAC notations: aa:bb, aa-bb, aabb.ccdd
  if (/^[0-9a-f:.\-\s]+$/.test(text)) {
    const hex = text.replace(/[^0-9a-f]/g, '');
    if (hex.length >= 4 && hex.length <= 12) return { text, hex: hex === text ? null : hex };
  }
  return { text, hex: null };
}

/** `aabbccddeeff` (or any notation) → `aa:bb:cc:dd:ee:ff`; null when it is not a full MAC. */
export function fullMac(v: string): string | null {
  const hex = v.toLowerCase().replace(/[^0-9a-f]/g, '');
  return /^[0-9a-f]{12}$/.test(hex) && /^[0-9a-f:.\-\s]+$/i.test(v.trim()) ? hex.replace(/(..)(?=.)/g, '$1:') : null;
}

/**
 * Keyset cursor: the last row's created_at (full microsecond precision, as text from Postgres) and id,
 * plus the total of the first page so "load more" does not count again. `+` marks a capped total.
 */
export type GuestCursor = { createdAt: string; id: string; total?: number; capped?: boolean };

export const encodeCursor = (createdAt: string, id: string, total?: { value: number; capped: boolean }) =>
  Buffer.from(`${createdAt}|${id}${total ? `|${total.value}${total.capped ? '+' : ''}` : ''}`, 'utf8').toString('base64url');

export function decodeCursor(cursor: string | undefined): GuestCursor | null {
  if (!cursor) return null;
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\|(\d{1,9})(\+)?)?$/.exec(raw);
  if (!m) return null;
  return m[3] === undefined ? { createdAt: m[1], id: m[2] } : { createdAt: m[1], id: m[2], total: Number(m[3]), capped: m[4] === '+' };
}

/** Start of `from` and the start of the day after `to`, in server time. */
export function dateRange(from?: string, to?: string) {
  const start = from ? new Date(`${from}T00:00:00`) : null;
  let end: Date | null = null;
  if (to) {
    end = new Date(`${to}T00:00:00`);
    end.setDate(end.getDate() + 1);
  }
  return { start, end };
}

type StatusRow = { status: string; accessUntil: Date | null; emailVerifyUntil: Date | null; emailVerifiedAt: Date | null };

/** The status as the admin sees it, the same buckets as the `status` filter. */
export function displayStatus(r: StatusRow, now = new Date()): Exclude<GuestStatusFilter, 'all'> {
  if (r.status === 'authorized') return r.accessUntil && r.accessUntil > now ? 'online' : 'expired';
  if (r.status === 'failed') return 'failed';
  if (r.emailVerifyUntil && !r.emailVerifiedAt) return 'unverified';
  return 'pending';
}

export const CSV_HEADER = ['arrived', 'status', 'method', 'name', 'email', 'email_confirmed', 'phone', 'marketing_opt_in', 'voucher', 'package', 'device', 'site', 'access_until'];

export type CsvGuest = StatusRow & {
  createdAt: Date;
  method: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  marketingOptIn: boolean;
  voucherCode: string | null;
  packageName: string | null;
  clientMac: string;
  siteName: string | null;
};

export function csvRow(r: CsvGuest, now = new Date()) {
  return [
    r.createdAt,
    displayStatus(r, now),
    r.method,
    r.name,
    r.email,
    r.emailVerifiedAt,
    r.phone,
    r.marketingOptIn ? 'yes' : 'no',
    r.voucherCode,
    r.packageName,
    r.clientMac,
    r.siteName,
    r.accessUntil,
  ]
    .map(csvCell)
    .join(',');
}

/** The whole file: BOM for Excel, header, CRLF line ends (as the contacts export). */
export const toCsv = (rows: CsvGuest[], now = new Date()) => `\uFEFF${[CSV_HEADER.join(','), ...rows.map((r) => csvRow(r, now))].join('\r\n')}\r\n`;
