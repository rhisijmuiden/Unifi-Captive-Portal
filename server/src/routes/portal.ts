import { and, count, desc, eq, gt, gte, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { audit, tenantExportScope, tenantScope } from '../lib/auth.js';
import { badRequest, notFound } from '../lib/errors.js';
import { uuidParam } from '../lib/ids.js';
import { endGuestAccess, getPortalSettings } from '../services/guests.js';
import { formatCode } from '../services/vouchers.js';
import { CSV_MAX_ROWS, GUEST_TOTAL_CAP, VERIFY_TOKEN_TTL_MS, dateRange, decodeCursor, encodeCursor, escapeLike, fullMac, guestQuery, searchTerms, toCsv } from '../services/guestSearch.js';
import { guestLocales } from '../shared/guestStrings.js';
import { loginMethods, type LoginMethod } from '../shared/portalDesign.js';
import { clearDecision, decide, grantRequestedVisit, listAccessRequests, MAX_APPROVERS } from '../services/accessRequests.js';

export const accessDecisionInput = z.object({ decision: z.enum(['approve', 'reject', 'clear']) });

const texts = z.record(z.string().regex(/^[a-z]{2}$/), z.string().max(5000));

const fieldMode = z.enum(['off', 'optional', 'required']);

export const portalInput = z.object({
  title: texts,
  welcome: texts,
  terms: texts,
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'errors.colorFormat'),
  requireTerms: z.boolean(),
  timeLimitMinutes: z.coerce.number().int().min(5).max(525_600),
  dataLimitMb: z.coerce.number().int().min(1).max(1_048_576).nullable(),
  downKbps: z.coerce.number().int().min(64).max(100_000).nullable(),
  upKbps: z.coerce.number().int().min(64).max(100_000).nullable(),
  successUrl: z
    .string()
    .trim()
    .regex(/^https?:\/\/\S+$/, 'errors.urlFormat')
    .nullable()
    .or(z.literal('').transform(() => null)),
  auth: z.object({
    methods: z.array(z.enum(loginMethods as [LoginMethod, ...LoginMethod[]])).max(loginMethods.length),
    emailName: fieldMode,
    emailPhone: fieldMode,
    marketingOptIn: z.boolean(),
    welcomeMail: z.boolean(),
    paymentEmail: fieldMode,
    // Defaults keep API clients that predate "Ask for access" working
    approvers: z.array(z.string().trim().toLowerCase().email('errors.emailFormat').max(254)).max(MAX_APPROVERS).default([]),
    approvalRemember: z.boolean().default(true),
    // Defaults keep API clients that predate the e-mail confirmation working
    emailVerify: z.boolean().default(false),
    emailVerifyMinutes: z.coerce.number().int().min(2).max(60).default(10),
  }),
  languages: z.array(z.enum(guestLocales as [string, ...string[]])).min(1).max(guestLocales.length),
});

export async function portalRoutes(app: FastifyInstance) {
  app.get('/api/portal-settings', async (req) => {
    const tenantId = tenantScope(req);
    return { settings: await getPortalSettings(tenantId) };
  });

  app.put('/api/portal-settings', async (req) => {
    const parsed = portalInput.parse(req.body);
    const values = {
      ...parsed,
      languages: [...new Set(parsed.languages)],
      auth: { ...parsed.auth, methods: [...new Set(parsed.auth.methods)], approvers: [...new Set(parsed.auth.approvers)] },
    };
    const tenantId = tenantScope(req, true);
    const [settings] = await db
      .insert(schema.portalSettings)
      .values({ tenantId, ...values })
      .onConflictDoUpdate({ target: schema.portalSettings.tenantId, set: { ...values, updatedAt: new Date() } })
      .returning();
    await audit(req, 'portal.updated', undefined, tenantId);
    return { settings };
  });

  /**
   * Guests, newest first: search by name, e-mail, phone or device MAC (any notation or a fragment),
   * filter by status and arrival date, keyset pages, or everything as CSV.
   */
  app.get('/api/guests', async (req, reply) => {
    const query = guestQuery.parse(req.query);
    // The list is for every team member; a download of personal data only for customer admins (and write keys)
    const tenantId = query.format === 'csv' ? tenantExportScope(req, 'guests') : tenantScope(req);
    const g = schema.guestSessions;
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // Signed up by e-mail and never confirmed (the status filter: all history) …
    const unverified = and(isNotNull(g.emailVerifyUntil), isNull(g.emailVerifiedAt), ne(g.status, 'authorized'), ne(g.status, 'failed'));
    // … and of those, the ones whose link can still be clicked (the tile; partial index guest_sessions_verify_open_idx)
    const awaiting = and(isNotNull(g.emailVerifyTokenHash), gt(g.emailVerifySentAt, new Date(now.getTime() - VERIFY_TOKEN_TTL_MS)), unverified);

    const filters: (SQL | undefined)[] = [eq(g.tenantId, tenantId)];
    const terms = searchTerms(query.q);
    if (terms) {
      const mac = fullMac(terms.text);
      if (mac) filters.push(eq(g.clientMac, mac));
      else {
        // The trigram index expression itself (schema.ts), so the index is used; columns qualified, the joined tables have a "name" too
        const blob = schema.guestSearchText(g);
        const like = (v: string) => sql`${blob} like ${`%${escapeLike(v)}%`}`;
        filters.push(terms.hex ? or(like(terms.text), like(terms.hex)) : like(terms.text));
      }
    }
    if (query.status === 'online') filters.push(eq(g.status, 'authorized'), gt(g.accessUntil, now));
    if (query.status === 'expired') filters.push(eq(g.status, 'authorized'), or(isNull(g.accessUntil), lte(g.accessUntil, now)));
    if (query.status === 'failed') filters.push(eq(g.status, 'failed'));
    if (query.status === 'unverified') filters.push(unverified);
    if (query.status === 'pending') filters.push(eq(g.status, 'pending'), or(isNull(g.emailVerifyUntil), isNotNull(g.emailVerifiedAt)));
    const { start, end } = dateRange(query.from, query.to);
    if (start) filters.push(gte(g.createdAt, start));
    if (end) filters.push(lt(g.createdAt, end));
    const where = and(...filters);

    const base = () =>
      db
        .select({
          session: g,
          // Full precision for the keyset cursor; a JS Date would drop the microseconds
          cursorAt: sql<string>`to_char(${g.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          siteName: schema.consoleSites.displayName,
          voucherCode: schema.vouchers.code,
          packageName: schema.payments.packageName,
        })
        .from(g)
        .leftJoin(schema.consoleSites, eq(schema.consoleSites.id, g.consoleSiteId))
        .leftJoin(schema.vouchers, eq(schema.vouchers.id, g.voucherId))
        .leftJoin(schema.payments, eq(schema.payments.id, g.paymentId));

    if (query.format === 'csv') {
      const rows = await base().where(where).orderBy(desc(g.createdAt), desc(g.id)).limit(CSV_MAX_ROWS);
      await audit(req, 'guests.exported', { count: rows.length, q: query.q ? true : undefined, status: query.status }, tenantId);
      const csv = toCsv(rows.map(({ session, siteName, voucherCode, packageName }) => ({ ...session, siteName, voucherCode: voucherCode && formatCode(voucherCode), packageName })), now);
      return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="guests.csv"').send(csv);
    }

    const cursor = decodeCursor(query.cursor);
    if (query.cursor && !cursor) throw badRequest('errors.invalidInput', { field: 'cursor' });
    const page = cursor ? and(where, sql`(${g.createdAt}, ${g.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`) : where;
    // The total is counted once, on the first page, and only up to GUEST_TOTAL_CAP matches; later pages carry it in the cursor
    const carried = cursor?.total !== undefined ? { value: Math.min(cursor.total, GUEST_TOTAL_CAP), capped: Boolean(cursor.capped) } : null;
    const countMatches = () =>
      db
        .select({ value: count() })
        .from(db.select({ one: sql`1` }).from(g).where(where).limit(GUEST_TOTAL_CAP + 1).as('matches'))
        .then(([r]) => ({ value: Math.min(r.value, GUEST_TOTAL_CAP), capped: r.value > GUEST_TOTAL_CAP }));
    const [rows, total, [today], [online], [open]] = await Promise.all([
      base().where(page).orderBy(desc(g.createdAt), desc(g.id)).limit(query.limit + 1),
      carried ?? countMatches(),
      db.select({ value: count() }).from(g).where(and(eq(g.tenantId, tenantId), eq(g.status, 'authorized'), gte(g.authorizedAt, startOfDay))),
      db.select({ value: count() }).from(g).where(and(eq(g.tenantId, tenantId), eq(g.status, 'authorized'), gt(g.accessUntil, now))),
      db.select({ value: count() }).from(g).where(and(eq(g.tenantId, tenantId), awaiting)),
    ]);
    const more = rows.length > query.limit;
    const shown = rows.slice(0, query.limit);
    const last = shown.at(-1);
    return {
      guests: shown.map(({ session: { token: _token, emailVerifyTokenHash: _hash, emailVerifySentAt: _sentAt, emailVerifySentCount: _sent, ...s }, siteName, voucherCode, packageName }) => ({
        ...s,
        siteName,
        voucherCode: voucherCode && formatCode(voucherCode),
        packageName,
      })),
      nextCursor: more && last ? encodeCursor(last.cursorAt, last.session.id, total) : null,
      total: total.value,
      totalCapped: total.capped,
      stats: { today: today.value, active: online.value, unverified: open.value },
    };
  });

  // "Ask for access": the requests, newest first; the latest one per device is the one in force
  app.get('/api/access-requests', async (req) => {
    const tenantId = tenantScope(req);
    return { requests: await listAccessRequests(tenantId) };
  });

  /** An admin decides an open request, revokes an approval or unblocks a rejected device. */
  app.post<{ Params: { id: string } }>('/api/access-requests/:id/decision', async (req) => {
    const tenantId = tenantScope(req, true);
    const id = uuidParam(req.params.id);
    const { decision } = accessDecisionInput.parse(req.body);
    const by = req.user?.email ?? (req.apiKey ? `API key ${req.apiKey.name ?? ''}`.trim() : 'admin');
    const owned = await db.query.accessRequests.findFirst({ where: and(eq(schema.accessRequests.id, id), eq(schema.accessRequests.tenantId, tenantId)), columns: { id: true } });
    if (!owned) throw notFound();
    const updated = decision === 'clear' ? await clearDecision(tenantId, id, by) : await decide(id, decision === 'approve' ? 'approved' : 'rejected', by, { allowExpired: true });
    if (!updated) throw badRequest('errors.accessRequestDecided');
    await audit(req, `access.${updated.status}`, { request: updated.id, clientMac: updated.clientMac, via: 'admin' }, tenantId);
    // Approved: connect the device right away when it is still waiting on the network
    const connected = updated.status === 'approved' ? (await grantRequestedVisit(updated)).ok : false;
    // Revoked: the device is taken off the network now, not when its time runs out
    if (updated.status === 'revoked') await endGuestAccess(tenantId, eq(schema.guestSessions.clientMac, updated.clientMac));
    return { ok: true, status: updated.status, connected };
  });

  // Removes a guest's personal data (e.g. on request under the GDPR)
  app.delete<{ Params: { id: string } }>('/api/guests/:id', async (req) => {
    const tenantId = tenantScope(req, true);
    const [row] = await db
      .delete(schema.guestSessions)
      .where(and(eq(schema.guestSessions.id, uuidParam(req.params.id)), eq(schema.guestSessions.tenantId, tenantId)))
      .returning({ id: schema.guestSessions.id });
    if (!row) throw notFound();
    await audit(req, 'guest.deleted', undefined, tenantId);
    return { ok: true };
  });
}
