import { and, asc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, schema } from '../db/index.js';
import type { PortalSettings } from '../db/schema.js';
import { DEFAULT_LOCALE, normalizeLocale, t, type Locale } from '../i18n/index.js';
import { authorizeSession, createGuestSession, designFor, getPortalSettings, isExpired, resolveSite } from '../services/guests.js';
import { hostnameTenant, tenantPortalOrigin } from '../services/hostnames.js';
import { formatDateTime, sendGuestMail } from '../services/notifications.js';
import { packageName, PaymentError, refreshPayment, startPayment, verifyStripeSignature } from '../services/payments.js';
import { adminBaseUrl } from '../services/settings.js';
import { getTenantSettings } from '../services/tenantSettings.js';
import { claimVoucher, releaseVoucher } from '../services/vouchers.js';
import { facebookConfigured, facebookLoginUrl, facebookProfile } from '../services/facebook.js';
import { devicesOnStay, findStay, normalizeRoom, roomFailed, roomLocked, syncIfStale } from '../services/hotel.js';
import { maskPhone, pendingCode, sendGuestCode, smsConfigured, verifyGuestCode } from '../services/sms.js';
import { countAd, pickAd } from '../services/ads.js';
import { designedByFor } from '../services/resellers.js';
import { completePrivacyRequest, createPrivacyRequest, findPrivacyRequest, knowsEmail } from '../services/marketing.js';
import { audit } from '../lib/auth.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { VERIFY_TOKEN_TTL_MS } from '../services/guestSearch.js';
import type { GuestSession, PortalAd } from '../db/schema.js';
import { oidcConfigured, oidcLoginUrl, oidcProfile, oidcProviders, type OidcProvider } from '../services/socialLogin.js';
import {
  approvalReady,
  createAccessRequest,
  decide,
  deviceGate,
  dropRequest,
  findByToken,
  gateFor,
  grantRequestedVisit,
  grantVisit,
  latestForDevice,
  sendAccessRequestMails,
  viewStatus,
} from '../services/accessRequests.js';
import { fill, guestStrings, moneyLabel, type GuestStrings } from '../shared/guestStrings.js';
import { pickText, type LoginContext, type LoginMethod } from '../shared/portalDesign.js';
import { esc, renderDetails, renderGuestPage, renderMessage } from '../views/portal.js';

type GuestQuery = { id?: string; ap?: string; ssid?: string; url?: string; t?: string; lang?: string };
type ConnectBody = Partial<Record<'method' | 'terms' | 'lang' | 'name' | 'email' | 'phone' | 'marketing' | 'code' | 'package' | 'room' | 'surname' | 'resend' | 'message', string>>;

/** E-mail confirmation: at most this many mails per guest page, this far apart (link lifetime: VERIFY_TOKEN_TTL_MS). */
const VERIFY_MAX_MAILS = 3;
const VERIFY_RESEND_GAP_MS = 60_000;
/** And at most this many per device (MAC) per customer per hour, over all its guest pages. */
export const VERIFY_DEVICE_MAX_MAILS = 6;
const VERIFY_DEVICE_WINDOW_MS = 60 * 60_000;
/** A device gets one short window without confirmation per day. */
const VERIFY_WINDOW_RESET_MS = 24 * 60 * 60_000;
/** An address confirmed on a device is trusted again on that device for this long. */
const VERIFY_REMEMBER_MS = 30 * 24 * 60 * 60_000;
/** A confirmation was asked on this guest page and not given yet. */
const verifyOpen = (s: GuestSession) => Boolean(s.emailVerifyUntil && !s.emailVerifiedAt && s.status !== 'authorized');

const MAC_RE = /^([0-9a-f]{2}[:-]?){5}[0-9a-f]{2}$/i;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
const safeUrl = (u: string | null | undefined) => (u && /^https?:\/\/[^\s"'<>]+$/i.test(u) ? u : null);
const clean = (v: string | undefined, max: number) => (v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

/** Guest language: explicit ?lang= choice, then the browser's languages, limited to what the portal offers. */
function guestLocale(req: FastifyRequest, chosen: string | null | undefined, offered?: string[]): Locale {
  const allowed = (offered?.length ? offered : [DEFAULT_LOCALE]).map((l) => normalizeLocale(l)).filter(Boolean) as Locale[];
  const ok = (l: Locale | null): l is Locale => Boolean(l && allowed.includes(l));
  const pick = normalizeLocale(chosen);
  if (ok(pick)) return pick;
  const fromBrowser = String(req.headers['accept-language'] ?? '')
    .split(',')
    .map((part) => normalizeLocale(part.split(';')[0].trim()))
    .find(ok);
  return fromBrowser ?? allowed[0] ?? DEFAULT_LOCALE;
}

function html(reply: FastifyReply, body: string, status = 200) {
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'")
    .type('text/html; charset=utf-8')
    .send(body);
}

/** The customer's privacy page, linked in the guest portal footer. */
const slugs = new Map<string, string>();
async function privacyPath(tenantId: string) {
  let slug = slugs.get(tenantId);
  if (!slug) {
    const t = await db.query.tenants.findFirst({ where: eq(schema.tenants.id, tenantId), columns: { slug: true } });
    if (!t) return undefined;
    slug = t.slug;
    slugs.set(tenantId, slug);
  }
  return `/portal/privacy/${slug}`;
}

/** An advert's image or video; "after" adverts link through the click counter. */
function adHtml(ad: PortalAd, label: string, token?: string) {
  const src = `/portal/media/${ad.mediaId}`;
  const media =
    ad.kind === 'video'
      ? `<video src="${src}" autoplay muted playsinline${ad.placement === 'after' ? ' loop' : ''} controls preload="auto"></video>`
      : `<img src="${src}" alt="${esc(ad.name)}">`;
  const linked = ad.placement === 'after' && token && safeUrl(ad.linkUrl) ? `<a href="/portal/ad/${ad.id}/click?s=${encodeURIComponent(token)}" rel="noopener">${media}</a>` : media;
  return `<div class="cp-ad">${linked}<small>${esc(label)}</small></div>`;
}

/** The address the guest is on, for links that must come back here (payment return). */
const ownOrigin = (req: FastifyRequest) => `${req.protocol}://${req.host}`;

async function loginContext(p: PortalSettings, locale: Locale, action: string): Promise<LoginContext> {
  let methods = p.auth.methods.filter((m, i, all) => all.indexOf(m) === i);
  let packages: LoginContext['packages'] = [];
  // Fetch every settings group the enabled methods need at once instead of one round trip after another
  const wants = (m: string) => methods.includes(m as LoginMethod);
  const [paySettings, socialSettings, smsSettings, approvalOk] = await Promise.all([
    wants('payment') ? getTenantSettings(p.tenantId, 'payments') : null,
    methods.some((m) => m === 'facebook' || (oidcProviders as string[]).includes(m)) ? getTenantSettings(p.tenantId, 'social') : null,
    wants('sms') ? getTenantSettings(p.tenantId, 'sms') : null,
    wants('approval') ? approvalReady(p.auth) : true,
  ]);
  if (methods.includes('payment')) {
    const pay = paySettings!;
    const configured = (pay.provider === 'mollie' && pay.mollieApiKey) || (pay.provider === 'stripe' && pay.stripeSecretKey);
    if (configured) {
      const rows = await db.query.paymentPackages.findMany({
        where: and(eq(schema.paymentPackages.tenantId, p.tenantId), eq(schema.paymentPackages.active, true)),
        orderBy: [asc(schema.paymentPackages.sortOrder), asc(schema.paymentPackages.priceCents)],
      });
      packages = rows.map((r) => ({ id: r.id, name: packageName(r, locale), price: moneyLabel(locale, r.priceCents, pay.currency), minutes: r.durationMinutes }));
    }
    if (!packages.length) methods = methods.filter((m) => m !== 'payment');
  }
  if (methods.some((m) => m === 'facebook' || (oidcProviders as string[]).includes(m))) {
    const social = socialSettings!;
    methods = methods.filter((m) => (m === 'facebook' ? facebookConfigured(social) : (oidcProviders as string[]).includes(m) ? oidcConfigured(social, m as OidcProvider) : true));
  }
  if (methods.includes('approval') && !approvalOk) methods = methods.filter((m) => m !== 'approval');
  let smsCountry: string | undefined;
  if (methods.includes('sms')) {
    const sms = smsSettings!;
    if (smsConfigured(sms)) smsCountry = sms.defaultCountry;
    else methods = methods.filter((m) => m !== 'sms');
  }
  return {
    smsCountry,
    methods,
    requireTerms: p.requireTerms,
    terms: pickText(p.terms, locale, p.languages[0] ?? DEFAULT_LOCALE),
    emailFields: { name: p.auth.emailName, phone: p.auth.emailPhone, marketing: p.auth.marketingOptIn },
    paymentEmail: p.auth.paymentEmail,
    packages,
    action,
  };
}

export async function guestPortalRoutes(app: FastifyInstance) {
  /**
   * UniFi sends a guest here when "External portal server" points at this server:
   * http://<server>/guest/s/<site>/?ap=<ap mac>&id=<client mac>&t=<time>&url=<page>&ssid=<ssid>
   */
  const receive = async (req: FastifyRequest<{ Params: { site: string }; Querystring: GuestQuery }>, reply: FastifyReply) => {
    const q = req.query;
    const locale = guestLocale(req, q.lang, Object.keys(guestStrings));
    if (!q.id || !MAC_RE.test(q.id)) {
      // An id that is present but not a MAC usually means "Encrypted URL" is on in the UniFi hotspot settings
      if (q.id) req.log.warn({ site: req.params.site }, 'Guest redirect without a plain client MAC: turn off "Encrypted URL" in the UniFi hotspot portal settings');
      return html(reply, renderMessage(locale, t(locale, 'portal.expiredTitle'), t(locale, 'portal.expiredBody')), 400);
    }
    const ap = q.ap && MAC_RE.test(q.ap) ? q.ap : null;
    const site = await resolveSite(req.params.site, ap);
    if (!site) {
      req.log.warn({ site: req.params.site, ap }, 'guest redirect for unknown site');
      return html(reply, renderMessage(locale, t(locale, 'portal.unknownTitle'), t(locale, 'portal.unknownBody')), 404);
    }
    // The portal origin is only a read, so look it up alongside the tenant
    const [tenant, portalOrigin] = await Promise.all([db.query.tenants.findFirst({ where: eq(schema.tenants.id, site.tenantId) }), tenantPortalOrigin(site.tenantId)]);
    // Also while the portal is paused for unpaid invoices
    if (!tenant || tenant.status === 'suspended' || tenant.billingSuspendedAt) {
      return html(reply, renderMessage(locale, t(locale, 'portal.suspendedTitle'), t(locale, 'portal.suspendedBody')), 403);
    }
    const session = await createGuestSession({
      tenantId: site.tenantId,
      consoleSiteId: site.id,
      clientMac: q.id,
      apMac: ap,
      ssid: q.ssid?.slice(0, 64) ?? null,
      originalUrl: safeUrl(q.url)?.slice(0, 2000) ?? null,
    });
    // Continue on the customer's own HTTPS hostname when it is ready, otherwise on this address
    const origin = portalOrigin ?? '';
    const lang = normalizeLocale(q.lang);
    return reply.header('cache-control', 'no-store').redirect(`${origin}/portal/${session.token}${lang ? `?lang=${lang}` : ''}`);
  };
  app.get('/guest/s/:site', receive);
  app.get('/guest/s/:site/', receive);
  app.get('/guest/s/:site/*', receive);

  // Images from the editor; guests load them before they have internet
  app.get<{ Params: { id: string } }>('/portal/media/:id', async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return reply.code(404).send();
    const row = await db.query.media.findFirst({ where: eq(schema.media.id, req.params.id) });
    if (!row) return reply.code(404).send();
    reply
      .header('cache-control', 'public, max-age=31536000, immutable')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('accept-ranges', 'bytes')
      .type(row.mime);
    // Videos: iPhones only play what can be fetched in ranges
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const size = row.data.length;
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) return reply.code(416).header('content-range', `bytes */${size}`).send();
      return reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`).send(row.data.subarray(start, end + 1));
    }
    return reply.send(row.data);
  });

  const render = async (
    req: FastifyRequest,
    reply: FastifyReply,
    p: PortalSettings,
    opts: { locale: Locale; path: string; action: string; error?: string; active?: LoginMethod; values?: LoginContext['values']; status?: number; smsSent?: LoginContext['smsSent'] },
  ) => {
    // Independent lookups: run them side by side instead of one after another
    const [login, privacyHref, designedBy] = await Promise.all([loginContext(p, opts.locale, opts.action), privacyPath(p.tenantId), designedByFor(p.tenantId)]);
    const s = guestStrings[opts.locale];
    return html(
      reply,
      renderGuestPage({
        privacyHref, designedBy,
        locale: opts.locale,
        design: designFor(p),
        languages: p.languages,
        path: opts.path,
        title: pickText(p.title, opts.locale, p.languages[0]) || s.defaultTitle,
        login: { ...login, error: opts.error, active: opts.active, values: opts.values, smsSent: opts.smsSent },
      }),
      opts.status,
    );
  };

  // On a customer hostname: shows the guest page without connecting, to check the hostname and SSL
  app.get<{ Querystring: { lang?: string } }>('/portal/preview', async (req, reply) => {
    const { tenantId } = await hostnameTenant(req.hostname);
    if (!tenantId) {
      const locale = guestLocale(req, req.query.lang, Object.keys(guestStrings));
      return html(reply, renderMessage(locale, t(locale, 'portal.unknownTitle'), t(locale, 'portal.unknownBody')), 404);
    }
    const p = await getPortalSettings(tenantId);
    const locale = guestLocale(req, req.query.lang, p.languages);
    return render(req, reply, p, { locale, path: '/portal/preview', action: '/portal/preview' });
  });

  app.post('/portal/preview', async (_req, reply) => reply.redirect('/portal/preview', 303));

  const loadSession = (token: string) => db.query.guestSessions.findFirst({ where: eq(schema.guestSessions.token, token) });

  // ── E-mail confirmation helpers ──

  /** Did this device confirm this address at this customer before? Then no new confirmation is asked. */
  const emailConfirmedBefore = async (s: GuestSession, email: string) => {
    const g = schema.guestSessions;
    const hit = await db.query.guestSessions.findFirst({
      where: and(eq(g.tenantId, s.tenantId), eq(g.clientMac, s.clientMac), eq(g.email, email), gt(g.emailVerifiedAt, new Date(Date.now() - VERIFY_REMEMBER_MS))),
      columns: { id: true },
    });
    return Boolean(hit);
  };

  /**
   * End of this device's short access without confirmation. A device gets one short window per day: signing up
   * again (another address, a new guest page) only gets what is left of it, so the time limit cannot be dodged.
   */
  const shortAccessDeadline = async (s: GuestSession, minutes: number) => {
    const g = schema.guestSessions;
    const [row] = await db
      .select({ until: sql<Date | null>`min(${g.emailVerifyUntil})` })
      .from(g)
      .where(and(eq(g.tenantId, s.tenantId), eq(g.clientMac, s.clientMac), isNull(g.emailVerifiedAt), gt(g.emailVerifyUntil, new Date(Date.now() - VERIFY_WINDOW_RESET_MS))));
    return row?.until ? new Date(row.until) : new Date(Date.now() + minutes * 60_000);
  };

  /**
   * Confirmation mails this device (MAC) had sent at this customer in the last hour, over all its guest pages.
   * A new guest page is one redirect away, so the per-page limit alone would not stop a mail flood.
   */
  const verifyMailsByDevice = async (s: GuestSession) => {
    const g = schema.guestSessions;
    const [row] = await db
      .select({ value: sql<number>`coalesce(sum(${g.emailVerifySentCount}), 0)::int` })
      .from(g)
      .where(and(eq(g.tenantId, s.tenantId), eq(g.clientMac, s.clientMac), gt(g.emailVerifySentAt, new Date(Date.now() - VERIFY_DEVICE_WINDOW_MS))));
    return row?.value ?? 0;
  };

  const sendVerifyMail = async (s: GuestSession, token: string, input: { name: string | null; email: string; locale: Locale; minutes: number }) => {
    const origin = (await tenantPortalOrigin(s.tenantId)) ?? (await adminBaseUrl());
    return sendGuestMail('guestVerify', s.tenantId, input.email, input.locale, {
      name: input.name ?? '',
      email: input.email,
      validUntil: null,
      minutes: input.minutes,
      actionUrl: `${origin}/portal/verify/${token}?lang=${input.locale}`,
    });
  };

  const expired = (reply: FastifyReply, locale: Locale) => html(reply, renderMessage(locale, t(locale, 'portal.expiredTitle'), t(locale, 'portal.expiredBody')), 410);

  const pageOpts = async (p: PortalSettings, path: string) => {
    const [privacyHref, designedBy] = await Promise.all([privacyPath(p.tenantId), designedByFor(p.tenantId)]);
    return { design: designFor(p), languages: p.languages, path, privacyHref, designedBy };
  };

  const denied = async (reply: FastifyReply, p: PortalSettings, locale: Locale, path: string) => {
    const g = guestStrings[locale];
    return html(reply, renderMessage(locale, g.approvalDeniedTitle, g.approvalDeniedBody, await pageOpts(p, path)), 403);
  };

  /** Connects a visit on an approval, or shows why it could not be done with a way to try again. */
  const connectApproved = async (reply: FastifyReply, s: GuestSession, p: PortalSettings, locale: Locale, request: Parameters<typeof grantVisit>[1], retryHref: string) => {
    const result = await grantVisit(s, request, { retries: 1 });
    if (result.ok) return reply.redirect(`/portal/${s.token}/done`, 303);
    const g = guestStrings[locale];
    const retry = `<a class="cp-btn" href="${esc(retryHref)}">${esc(g.retry)}</a>`;
    return html(reply, renderMessage(locale, g.failedTitle, g.failedBody, { ...(await pageOpts(p, `/portal/${s.token}`)), extra: retry }), 502);
  };

  /**
   * "Ask for access" decides before any way of connecting is offered. Only while the method is
   * switched on: turning it off makes the portal behave as before, rejections included.
   */
  const approvalGate = async (req: FastifyRequest, reply: FastifyReply, s: GuestSession, p: PortalSettings, locale: Locale) => {
    if (!p.auth.methods.includes('approval')) return null;
    const gate = await deviceGate(s, p.auth);
    const path = `/portal/${s.token}`;
    if (gate.kind === 'blocked') return denied(reply, p, locale, path);
    if (gate.kind === 'waiting') return reply.header('cache-control', 'no-store').redirect(`${path}/approval?lang=${locale}`, 303);
    if (gate.kind === 'approved') {
      req.log.info({ session: s.id, request: gate.request.id }, 'approved device connected');
      return connectApproved(reply, s, p, locale, gate.request, `${path}?lang=${locale}`);
    }
    return null;
  };

  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/:token', async (req, reply) => {
    const s = await loadSession(req.params.token);
    if (!s || isExpired(s)) return expired(reply, guestLocale(req, req.query.lang, Object.keys(guestStrings)));
    if (s.status === 'authorized' && s.accessUntil && s.accessUntil > new Date()) return reply.redirect(`/portal/${s.token}/done`);
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, req.query.lang ?? s.locale, p.languages);
    // An e-mail confirmation is open and the short access still runs: back to its waiting page
    if (verifyOpen(s) && s.emailVerifyUntil! > new Date()) return reply.redirect(`/portal/${s.token}/verify?lang=${locale}`, 303);
    // "Ask for access"": a rejected device gets nothing, a waiting one its waiting page, an approved one goes on
    const gated = await approvalGate(req, reply, s, p, locale);
    if (gated) return gated;
    // A splash advert once per guest page, before the sign-in options
    if (!s.adSeenAt) {
      const [ad] = await Promise.all([pickAd(s.tenantId, 'before'), db.update(schema.guestSessions).set({ adSeenAt: new Date() }).where(eq(schema.guestSessions.id, s.id))]);
      if (ad) {
        void countAd(ad.id, 'views').catch(() => undefined);
        const g = guestStrings[locale];
        const seconds = Math.max(0, Math.min(60, ad.seconds));
        const gate = `<div class="cp-gate" style="--wait:${seconds}s">${seconds ? `<p class="cp-wait">${esc(fill(g.adWait, { n: seconds }))}</p>` : ''}<a class="cp-btn" href="/portal/${esc(s.token)}?lang=${locale}">${esc(g.adContinue)}</a></div>`;
        return html(reply, renderMessage(locale, '', '', { ...(await pageOpts(p, `/portal/${s.token}`)), extra: adHtml(ad, g.adLabel) + gate }));
      }
    }
    // A code was sent but not entered yet (e.g. after switching language): ask for it again
    const pending = p.auth.methods.includes('sms') ? await pendingCode(s.id) : null;
    return render(req, reply, p, {
      locale,
      path: `/portal/${s.token}`,
      action: `/portal/${s.token}/connect`,
      ...(pending && { active: 'sms' as const, values: { phone: pending.phone }, smsSent: { masked: maskPhone(pending.phone), canResend: pending.canResend } }),
    });
  });

  /** Connects the guest with the chosen method: free (click-through), e-mail, voucher or payment. */
  app.post<{ Params: { token: string }; Body: ConnectBody }>(
    '/portal/:token/connect',
    // Per guest page, not per IP: all guests of a location usually share one public IP address
    { config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `connect:${(req.params as { token?: string }).token ?? req.ip}` } } },
    async (req, reply) => {
      const s = await loadSession(req.params.token);
      const body = (req.body ?? {}) as ConnectBody;
      if (!s || isExpired(s)) return expired(reply, guestLocale(req, body.lang, Object.keys(guestStrings)));
      const p = await getPortalSettings(s.tenantId);
      const locale = guestLocale(req, body.lang ?? s.locale, p.languages);
      const g: GuestStrings = guestStrings[locale];
      const path = `/portal/${s.token}`;
      // A rejected or waiting device cannot get around the decision with another way of connecting
      if (p.auth.methods.includes('approval') && (await deviceGate(s, p.auth)).kind !== 'open') return reply.redirect(`${path}?lang=${locale}`, 303);
      const login = await loginContext(p, locale, `${path}/connect`);
      const method = (login.methods.includes(body.method as LoginMethod) ? body.method : login.methods.length === 1 ? login.methods[0] : null) as LoginMethod | null;
      const values = {
        name: clean(body.name, 120),
        email: clean(body.email, 254).toLowerCase(),
        phone: clean(body.phone, 40),
        code: clean(body.code, 32),
        package: clean(body.package, 40),
        room: clean(body.room, 20),
        surname: clean(body.surname, 80),
        // Line breaks are fine in a message; other control characters are not
        message: (body.message ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim().slice(0, 500),
      };
      const fail = (error: string, status = 400, smsSent?: LoginContext['smsSent']) => render(req, reply, p, { locale, path, action: `${path}/connect`, error, active: method ?? undefined, values, status, smsSent });

      if (!method) return fail(g.noMethods);
      // The SMS code step comes after the terms were accepted with the phone number
      const smsCodeStep = method === 'sms' && Boolean(values.code) && body.resend !== '1';
      if (p.requireTerms && body.terms !== '1' && !smsCodeStep && !(method === 'sms' && body.resend === '1')) return fail(g.mustAccept);
      await db.update(schema.guestSessions).set({ locale }).where(eq(schema.guestSessions.id, s.id));

      const failed = (error: string) => {
        req.log.warn({ session: s.id, error }, 'guest authorization failed');
        const retry = `<a class="cp-btn" href="${esc(path)}?lang=${locale}">${esc(g.retry)}</a>`;
        return html(reply, renderMessage(locale, g.failedTitle, g.failedBody, { extra: retry, design: designFor(p), languages: p.languages, path }), 502);
      };

      if (method === 'free') {
        const result = await authorizeSession(s, { settings: p, record: { method, locale } });
        return result.ok ? reply.redirect(`${path}/done`, 303) : failed(result.error);
      }

      if (method === 'approval') {
        if (!values.name) return fail(g.nameRequired);
        if (values.email && !EMAIL_RE.test(values.email)) return fail(g.emailInvalid);
        const { request, links } = await createAccessRequest({
          session: s,
          approvers: p.auth.approvers,
          name: values.name,
          email: values.email || null,
          message: values.message || null,
          locale,
        });
        const origin = (await tenantPortalOrigin(s.tenantId)) ?? (await adminBaseUrl());
        const sent = await sendAccessRequestMails(request, links, { origin, fallbackLocale: normalizeLocale(p.languages[0]) ?? DEFAULT_LOCALE });
        if (!sent) {
          // Nobody heard about it: forget the request so the guest is not left waiting
          await dropRequest(request.id);
          req.log.error({ session: s.id }, 'no access request e-mail could be sent');
          return fail(g.approvalUnavailable, 502);
        }
        req.log.info({ session: s.id, request: request.id, approvers: sent }, 'access requested');
        return reply.redirect(`${path}/approval?lang=${locale}`, 303);
      }

      if (method === 'email') {
        if (p.auth.emailName === 'required' && !values.name) return fail(g.nameRequired);
        if (!EMAIL_RE.test(values.email)) return fail(g.emailInvalid);
        if (p.auth.emailPhone === 'required' && !values.phone) return fail(g.phoneRequired);
        const record = {
          method,
          locale,
          email: values.email,
          name: p.auth.emailName === 'off' ? null : values.name || null,
          phone: p.auth.emailPhone === 'off' ? null : values.phone || null,
          marketingOptIn: p.auth.marketingOptIn && body.marketing === '1',
        };
        // Confirmation asked, and this device has not confirmed this address before: short access and a link by e-mail
        if (p.auth.emailVerify && !(await emailConfirmedBefore(s, values.email))) {
          if (s.emailVerifySentCount >= VERIFY_MAX_MAILS) return fail(g.verifyResendLimit, 429);
          if ((await verifyMailsByDevice(s)) >= VERIFY_DEVICE_MAX_MAILS) return fail(g.verifyResendLimit, 429);
          const deadline = await shortAccessDeadline(s, p.auth.emailVerifyMinutes);
          const minutes = Math.ceil((deadline.getTime() - Date.now()) / 60_000);
          if (minutes < 1) return fail(g.verifyTimeUsed, 403);
          // Short access first: it proves the device is on the customer's network. A guest page can be opened from
          // anywhere with a made-up MAC, and sending the mail before this would make the portal a mail cannon.
          const grace = await authorizeSession(s, { temporary: true, settings: p, limits: { timeLimitMinutes: minutes, dataLimitMb: p.dataLimitMb, downKbps: p.downKbps, upKbps: p.upKbps } });
          if (!grace.ok) return failed(grace.error);
          const token = randomToken();
          const gs = schema.guestSessions;
          // Counted in the statement itself, so parallel submits of one guest page cannot get past the limit
          const [claimed] = await db
            .update(gs)
            .set({
              ...record,
              emailVerifyUntil: deadline,
              emailVerifyTokenHash: sha256(token),
              emailVerifiedAt: null,
              emailVerifySentAt: new Date(),
              emailVerifySentCount: sql`${gs.emailVerifySentCount} + 1`,
            })
            .where(and(eq(gs.id, s.id), lt(gs.emailVerifySentCount, VERIFY_MAX_MAILS)))
            .returning({ id: gs.id });
          if (!claimed) return fail(g.verifyResendLimit, 429);
          if (!(await sendVerifyMail(s, token, { ...record, minutes }))) {
            await db.update(schema.guestSessions).set({ emailVerifyTokenHash: null, emailVerifyUntil: null }).where(eq(schema.guestSessions.id, s.id));
            req.log.error({ session: s.id }, 'e-mail confirmation could not be sent');
            return fail(g.verifyMailFailed, 502);
          }
          req.log.info({ session: s.id, minutes }, 'e-mail confirmation sent, short access granted');
          return reply.redirect(`${path}/verify?lang=${locale}`, 303);
        }
        const result = await authorizeSession(s, { settings: p, record });
        if (!result.ok) return failed(result.error);
        if (p.auth.welcomeMail) void sendGuestMail('guestWelcome', s.tenantId, values.email, locale, { name: values.name, email: values.email, validUntil: result.session.accessUntil });
        return reply.redirect(`${path}/done`, 303);
      }

      if (method === 'sms') {
        if (smsCodeStep) {
          const checked = await verifyGuestCode(s, values.code);
          if (!checked.ok) {
            const pending = await pendingCode(s.id);
            values.code = '';
            return fail(g[checked.reason], 400, pending ? { masked: maskPhone(pending.phone), canResend: pending.canResend } : undefined);
          }
          const result = await authorizeSession(s, { settings: p, record: { method, locale, phone: checked.phone } });
          return result.ok ? reply.redirect(`${path}/done`, 303) : failed(result.error);
        }
        try {
          const sent = await sendGuestCode(s, values.phone, g.smsText);
          if (!sent.ok) {
            const pending = sent.reason === 'smsWait' ? await pendingCode(s.id) : null;
            return fail(g[sent.reason], sent.reason === 'phoneInvalid' ? 400 : 429, pending ? { masked: maskPhone(pending.phone), canResend: pending.canResend } : undefined);
          }
          values.phone = sent.phone;
          return render(req, reply, p, { locale, path, action: `${path}/connect`, active: 'sms', values, smsSent: { masked: maskPhone(sent.phone), canResend: sent.canResend } });
        } catch (err) {
          req.log.error({ err, session: s.id }, 'sending SMS code failed');
          return fail(g.smsUnavailable, 502);
        }
      }

      if (method === 'room') {
        if (!values.room || !values.surname) return fail(g.roomInvalid);
        if (roomLocked(s.tenantId, values.room)) return fail(g.roomLocked, 429);
        let stay = await findStay(s.tenantId, values.room, values.surname);
        // Just checked in and the PMS has not been synced since: look again
        if (!stay && (await syncIfStale(s.tenantId))) stay = await findStay(s.tenantId, values.room, values.surname);
        if (!stay) {
          roomFailed(s.tenantId, values.room);
          return fail(g.roomInvalid);
        }
        const hotel = await getTenantSettings(s.tenantId, 'hotel');
        if ((await devicesOnStay(stay.id, s.clientMac)) >= hotel.devicesPerRoom) return fail(g.roomFull, 403);
        const minutes = Math.max(5, Math.ceil((stay.departure.getTime() - Date.now()) / 60_000));
        const result = await authorizeSession(s, {
          limits: { timeLimitMinutes: minutes, dataLimitMb: p.dataLimitMb, downKbps: p.downKbps, upKbps: p.upKbps },
          record: { method, locale, name: stay.surname, hotelStayId: stay.id },
        });
        req.log.info({ session: s.id, room: normalizeRoom(values.room) }, 'hotel guest signed in');
        return result.ok ? reply.redirect(`${path}/done`, 303) : failed(result.error);
      }

      if ((oidcProviders as string[]).includes(method) || method === 'facebook') {
        // The newsletter checkbox travels with the session to the provider and back
        await db.update(schema.guestSessions).set({ marketingOptIn: p.auth.marketingOptIn && body.marketing === '1' }).where(eq(schema.guestSessions.id, s.id));
      }

      if ((oidcProviders as string[]).includes(method)) {
        try {
          const started = await oidcLoginUrl(s.tenantId, method as OidcProvider, s.token, locale);
          if (started.graceMinutes > 0) {
            const grace = await authorizeSession(s, { temporary: true, retries: 1, limits: { timeLimitMinutes: started.graceMinutes, downKbps: 2048, upKbps: 1024 } });
            if (!grace.ok) req.log.warn({ session: s.id, error: grace.error }, `short access for ${method} failed; relying on pre-authorization`);
          }
          return reply.header('cache-control', 'no-store').redirect(started.url, 303);
        } catch (err) {
          req.log.error({ err, session: s.id }, `starting ${method} login failed`);
          return fail(g.socialFailed);
        }
      }

      if (method === 'voucher') {
        const claim = await claimVoucher(s.tenantId, values.code);
        if (!claim.ok) return fail(g[claim.reason]);
        const v = claim.voucher;
        const result = await authorizeSession(s, {
          limits: { timeLimitMinutes: v.durationMinutes, dataLimitMb: v.dataLimitMb ?? p.dataLimitMb, downKbps: v.downKbps ?? p.downKbps, upKbps: v.upKbps ?? p.upKbps },
          record: { method, locale, voucherId: v.id },
        });
        if (!result.ok) {
          await releaseVoucher(v.id);
          return failed(result.error);
        }
        return reply.redirect(`${path}/done`, 303);
      }

      if (method === 'facebook') {
        // Short access first: the Facebook login page must load before the guest is connected
        try {
          const fb = await facebookLoginUrl(s.tenantId, s.token, locale);
          if (fb.graceMinutes > 0) {
            const grace = await authorizeSession(s, { temporary: true, retries: 1, limits: { timeLimitMinutes: fb.graceMinutes, downKbps: 2048, upKbps: 1024 } });
            if (!grace.ok) req.log.warn({ session: s.id, error: grace.error }, 'short access for Facebook failed; relying on pre-authorization');
          }
          return reply.header('cache-control', 'no-store').redirect(fb.url, 303);
        } catch (err) {
          req.log.error({ err, session: s.id }, 'starting Facebook login failed');
          return fail(g.facebookFailed);
        }
      }

      // Payment: create the checkout, give short access so the payment page loads, then send the guest there
      const pkg = await db.query.paymentPackages.findFirst({
        where: and(eq(schema.paymentPackages.id, /^[0-9a-f-]{36}$/.test(values.package) ? values.package : '00000000-0000-0000-0000-000000000000'), eq(schema.paymentPackages.tenantId, s.tenantId), eq(schema.paymentPackages.active, true)),
      });
      if (!pkg) return fail(g.packageInvalid);
      if (values.email ? !EMAIL_RE.test(values.email) : p.auth.paymentEmail === 'required') return fail(g.emailInvalid);
      try {
        const webhookBase = (await tenantPortalOrigin(s.tenantId)) ?? (await adminBaseUrl());
        const started = await startPayment({ session: s, pkg, email: values.email || null, locale, returnBase: ownOrigin(req), webhookBase });
        await db.update(schema.guestSessions).set({ paymentId: started.payment.id, email: values.email || s.email }).where(eq(schema.guestSessions.id, s.id));
        if (started.graceMinutes > 0) {
          const grace = await authorizeSession(s, { temporary: true, retries: 1, limits: { timeLimitMinutes: started.graceMinutes, downKbps: 2048, upKbps: 1024 } });
          if (!grace.ok) req.log.warn({ session: s.id, error: grace.error }, 'short access for payment failed; relying on pre-authorization');
        }
        return reply.header('cache-control', 'no-store').redirect(started.url, 303);
      } catch (err) {
        req.log.error({ err, session: s.id }, 'starting payment failed');
        return fail(g.paymentUnavailable, err instanceof PaymentError ? 502 : 400);
      }
    },
  );

  /** Facebook sends the guest back here with a code; state is the guest page token. */
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/portal/oauth/facebook', async (req, reply) => {
    const s = req.query.state ? await loadSession(req.query.state.slice(0, 100)) : null;
    if (!s || isExpired(s)) return expired(reply, guestLocale(req, null, Object.keys(guestStrings)));
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    const again = () => render(req, reply, p, { locale, path, action: `${path}/connect`, error: g.facebookFailed, active: 'facebook', status: 400 });
    if (!req.query.code || req.query.error) return again();
    let profile: { id: string; name?: string; email?: string };
    try {
      profile = await facebookProfile(s.tenantId, req.query.code);
    } catch (err) {
      req.log.warn({ err, session: s.id }, 'facebook login failed');
      return again();
    }
    const result = await authorizeSession(s, { record: { method: 'facebook', locale, name: profile.name?.slice(0, 120) ?? null, email: profile.email?.toLowerCase().slice(0, 254) ?? null } });
    if (!result.ok) {
      const retry = `<a class="cp-btn" href="${esc(path)}?lang=${locale}">${esc(g.retry)}</a>`;
      return html(reply, renderMessage(locale, g.failedTitle, g.failedBody, { extra: retry, design: designFor(p), languages: p.languages, path }), 502);
    }
    return reply.redirect(`${path}/done`, 303);
  });

  /** Google and Microsoft send the guest back with a code (GET); Apple posts a form (form_post). */
  const oidcCallback = async (req: FastifyRequest, reply: FastifyReply, provider: OidcProvider, q: { code?: string; state?: string; error?: string; user?: string }) => {
    const s = q.state ? await loadSession(String(q.state).slice(0, 100)) : null;
    if (!s || isExpired(s)) return expired(reply, guestLocale(req, null, Object.keys(guestStrings)));
    if (s.status === 'authorized' && s.accessUntil && s.accessUntil > new Date()) return reply.redirect(`/portal/${s.token}/done`, 303);
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    const again = () => render(req, reply, p, { locale, path, action: `${path}/connect`, error: g.socialFailed, active: provider, status: 400 });
    if (!q.code || q.error) return again();
    let profile: { id: string; name?: string; email?: string };
    try {
      profile = await oidcProfile(s.tenantId, provider, String(q.code).slice(0, 2000), typeof q.user === 'string' ? q.user.slice(0, 2000) : undefined);
    } catch (err) {
      req.log.warn({ err, session: s.id }, `${provider} login failed`);
      return again();
    }
    const result = await authorizeSession(s, { record: { method: provider, locale, name: profile.name?.slice(0, 120) ?? null, email: profile.email?.toLowerCase().slice(0, 254) ?? null } });
    if (!result.ok) {
      const retry = `<a class="cp-btn" href="${esc(path)}?lang=${locale}">${esc(g.retry)}</a>`;
      return html(reply, renderMessage(locale, g.failedTitle, g.failedBody, { extra: retry, design: designFor(p), languages: p.languages, path }), 502);
    }
    return reply.redirect(`${path}/done`, 303);
  };
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/portal/oauth/google', (req, reply) => oidcCallback(req, reply, 'google', req.query));
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/portal/oauth/microsoft', (req, reply) => oidcCallback(req, reply, 'microsoft', req.query));
  app.post<{ Body: { code?: string; state?: string; error?: string; user?: string } }>('/portal/oauth/apple', (req, reply) => oidcCallback(req, reply, 'apple', req.body ?? {}));

  /** The guest comes back from the payment page; the status is checked with the provider. */
  app.get<{ Params: { token: string }; Querystring: { p?: string; cancel?: string; lang?: string } }>('/portal/:token/pay/return', async (req, reply) => {
    const s = await loadSession(req.params.token);
    const pid = req.query.p && /^[0-9a-f-]{36}$/.test(req.query.p) ? req.query.p : null;
    const payment = s && pid ? await db.query.payments.findFirst({ where: and(eq(schema.payments.id, pid), eq(schema.payments.guestSessionId, s.id)) }) : null;
    if (!s || !payment) return expired(reply, guestLocale(req, req.query.lang, Object.keys(guestStrings)));
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, req.query.lang ?? payment.locale ?? s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    let current = payment;
    try {
      current = await refreshPayment(payment);
    } catch (err) {
      req.log.warn({ err, payment: payment.id }, 'payment status check failed');
    }
    if (current.status === 'paid') {
      const fresh = await loadSession(s.token);
      if (fresh?.status === 'authorized') return reply.redirect(`${path}/done`, 303);
      return html(reply, renderMessage(locale, g.failedTitle, g.failedBody, { extra: `<a class="cp-btn" href="${esc(req.url)}">${esc(g.retry)}</a>`, design: designFor(p), languages: p.languages, path: req.url.split('?')[0] }), 502);
    }
    if (current.status === 'open' && req.query.cancel !== '1') {
      const self = `${path}/pay/return?p=${payment.id}&lang=${locale}`;
      return html(reply, renderMessage(locale, g.paymentPendingTitle, g.paymentPendingBody, { design: designFor(p), languages: p.languages, path, refresh: { seconds: 3, url: self } }));
    }
    const retry = `<a class="cp-btn" href="${esc(path)}?lang=${locale}">${esc(g.retry)}</a>`;
    return html(reply, renderMessage(locale, g.paymentFailedTitle, g.paymentFailedBody, { extra: retry, design: designFor(p), languages: p.languages, path }));
  });

  // Mollie posts the payment id; we fetch the real status ourselves
  app.post<{ Body: { id?: string } }>('/portal/webhooks/mollie', async (req, reply) => {
    const id = typeof req.body?.id === 'string' ? req.body.id.slice(0, 64) : '';
    const payment = id ? await db.query.payments.findFirst({ where: and(eq(schema.payments.provider, 'mollie'), eq(schema.payments.providerRef, id)) }) : null;
    if (payment) await refreshPayment(payment).catch((err) => req.log.error({ err, payment: payment.id }, 'mollie webhook'));
    return reply.code(200).send('ok');
  });

  // Stripe: signed with the customer's webhook secret; the raw body is needed for the signature
  await app.register(async (sub) => {
    sub.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 256_000 }, (_req, body, done) => done(null, body));
    sub.post<{ Params: { tenantId: string }; Body: string }>('/portal/webhooks/stripe/:tenantId', async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/.test(req.params.tenantId)) return reply.code(404).send();
      const settings = await getTenantSettings(req.params.tenantId, 'payments');
      if (!verifyStripeSignature(String(req.body), req.headers['stripe-signature'] as string | undefined, settings.stripeWebhookSecret)) return reply.code(400).send('bad signature');
      const event = JSON.parse(String(req.body)) as { type?: string; data?: { object?: { id?: string } } };
      const ref = event.data?.object?.id;
      if (ref && event.type?.startsWith('checkout.session.')) {
        const payment = await db.query.payments.findFirst({ where: and(eq(schema.payments.provider, 'stripe'), eq(schema.payments.providerRef, ref), eq(schema.payments.tenantId, req.params.tenantId)) });
        if (payment) await refreshPayment(payment).catch((err) => req.log.error({ err, payment: payment.id }, 'stripe webhook'));
      }
      return reply.code(200).send({ received: true });
    });
  });

  /**
   * "You are connected": validity, an optional survey (then a Google review link), an
   * optional advert and the button onwards. Only a plain page forwards by itself.
   */
  const donePage = async (req: FastifyRequest, reply: FastifyReply, s: GuestSession, opts: { lang?: string; thanks?: boolean } = {}) => {
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, opts.lang ?? s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    const next = safeUrl(p.successUrl) ?? safeUrl(s.originalUrl);
    const until = s.accessUntil
      ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: process.env.TZ || 'Europe/Amsterdam' }).format(s.accessUntil)
      : null;
    // Independent lookups for this page, side by side
    const [survey, answeredRow, ad, privacyHref, designedBy] = await Promise.all([
      getTenantSettings(s.tenantId, 'survey'),
      db.query.surveyResponses.findFirst({ where: eq(schema.surveyResponses.guestSessionId, s.id), columns: { id: true } }),
      pickAd(s.tenantId, 'after'),
      privacyPath(s.tenantId),
      designedByFor(s.tenantId),
    ]);
    const answered = Boolean(answeredRow);
    const review = survey.reviewButton && safeUrl(survey.googleReviewUrl);
    const reviewBtn = review ? `<a class="cp-btn cp-btn-review" href="${esc(review)}" rel="noopener" target="_blank">${esc(g.reviewButton)}</a>` : '';
    let middle = '';
    if (opts.thanks) {
      middle = `<p class="cp-note">${esc(g.surveyThanksBody)}</p>${review ? `<p class="cp-note">${esc(g.reviewAsk)}</p>${reviewBtn}` : ''}`;
    } else if (survey.enabled && !answered) {
      const question = pickText(survey.question, locale, p.languages[0] ?? DEFAULT_LOCALE) || g.surveyDefault;
      const stars = [5, 4, 3, 2, 1]
        .map((n) => `<input type="radio" name="rating" value="${n}" id="cp-r${n}" required><label for="cp-r${n}" title="${esc(fill(g.surveyStars, { n }))}">★</label>`)
        .join('');
      const comment = survey.allowComment ? `<label class="cp-field"><span>${esc(g.surveyComment)} <small>(${esc(g.optional)})</small></span><textarea class="cp-input" name="comment" maxlength="1000"></textarea></label>` : '';
      middle = `<form method="post" action="${esc(path)}/survey" class="cp-panel cp-solo" style="margin-top:18px"><input type="hidden" name="lang" value="${locale}"><p class="cp-field"><span>${esc(question)}</span></p><div class="cp-stars" role="radiogroup" aria-label="${esc(g.surveyRate)}">${stars}</div>${comment}<button class="cp-btn" type="submit">${esc(g.surveySend)}</button></form>`;
    } else if (review && !answered) {
      middle = `<p class="cp-note">${esc(g.reviewAsk)}</p>${reviewBtn}`;
    }
    if (ad) void countAd(ad.id, 'views').catch(() => undefined);
    const onwards = next ? `<a class="cp-btn${middle ? ' cp-btn-outline' : ''}" style="margin-top:16px" href="${esc(next)}">${esc(g.continue)}</a>` : '';
    const extra = `${until ? `<p class="cp-note">${esc(g.validUntil.replace('{{time}}', until))}</p>` : ''}${ad ? adHtml(ad, g.adLabel, s.token) : ''}${middle}${onwards}`;
    const title = opts.thanks ? g.surveyThanksTitle : s.method === 'payment' ? g.paymentPaidTitle : g.successTitle;
    const refresh = next && !middle && !ad ? { seconds: 4, url: next } : undefined;
    return html(
      reply,
      renderMessage(locale, title, opts.thanks ? '' : refresh ? g.successBody : g.successBodyStay, {
        extra,
        design: designFor(p),
        languages: p.languages,
        path: `${path}/done`,
        privacyHref, designedBy,
        refresh,
      }),
    );
  };

  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/:token/done', async (req, reply) => {
    const s = await loadSession(req.params.token);
    if (!s || s.status !== 'authorized') return reply.redirect(`/portal/${req.params.token}`);
    return donePage(req, reply, s, { lang: req.query.lang });
  });

  app.post<{ Params: { token: string }; Body: { rating?: string; comment?: string; lang?: string } }>(
    '/portal/:token/survey',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const s = await loadSession(req.params.token);
      if (!s || s.status !== 'authorized') return reply.redirect(`/portal/${req.params.token}`, 303);
      const rating = Number(req.body?.rating);
      if (Number.isInteger(rating) && rating >= 1 && rating <= 5) {
        await db
          .insert(schema.surveyResponses)
          .values({ tenantId: s.tenantId, guestSessionId: s.id, rating, comment: clean(req.body?.comment, 1000).replace(/\s+/g, ' ') || null, locale: s.locale })
          .onConflictDoNothing();
        return donePage(req, reply, s, { lang: req.body?.lang, thanks: true });
      }
      return donePage(req, reply, s, { lang: req.body?.lang });
    },
  );

  /** A click on an advert on the "connected" page: counted, then on to the advertiser. */
  app.get<{ Params: { id: string }; Querystring: { s?: string } }>('/portal/ad/:id/click', async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return reply.code(404).send();
    const ad = await db.query.portalAds.findFirst({ where: eq(schema.portalAds.id, req.params.id) });
    const target = ad && safeUrl(ad.linkUrl);
    if (!ad || !target) return reply.code(404).send();
    const s = req.query.s ? await loadSession(String(req.query.s).slice(0, 100)) : null;
    if (s?.tenantId === ad.tenantId) await countAd(ad.id, 'clicks');
    return reply.header('cache-control', 'no-store').redirect(target);
  });

  // ── "Ask for access": the guest waits, an approver decides ──

  /**
   * The guest's waiting page. Refreshes by itself; connects the device once approved. Not bound to
   * the guest page's one-hour limit, because a decision can take longer.
   */
  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/:token/approval', async (req, reply) => {
    const s = await loadSession(req.params.token);
    if (!s) return expired(reply, guestLocale(req, req.query.lang, Object.keys(guestStrings)));
    if (s.status === 'authorized' && s.accessUntil && s.accessUntil > new Date()) return reply.redirect(`/portal/${s.token}/done`, 303);
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, req.query.lang ?? s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    if (!p.auth.methods.includes('approval')) return reply.redirect(`${path}?lang=${locale}`, 303);
    const latest = await latestForDevice(s.tenantId, s.clientMac);
    const gate = gateFor(latest, s, p.auth.approvalRemember);
    if (gate.kind === 'blocked') return denied(reply, p, locale, `${path}/approval`);
    if (gate.kind === 'approved') return connectApproved(reply, s, p, locale, gate.request, `${path}/approval?lang=${locale}`);
    if (gate.kind === 'waiting') {
      const self = `${path}/approval?lang=${locale}`;
      return html(reply, renderMessage(locale, g.approvalWaitTitle, g.approvalWaitBody, { ...(await pageOpts(p, `${path}/approval`)), refresh: { seconds: 5, url: self } }));
    }
    // Nothing open any more: expired unanswered, or an admin cleared the decision
    if (latest && viewStatus(latest) === 'expired') {
      const retry = `<a class="cp-btn" href="${esc(path)}?lang=${locale}">${esc(g.retry)}</a>`;
      return html(reply, renderMessage(locale, g.approvalExpiredTitle, g.approvalExpiredBody, { ...(await pageOpts(p, `${path}/approval`)), extra: retry }));
    }
    return reply.redirect(`${path}?lang=${locale}`, 303);
  });

  /** The approver's page behind the e-mailed link: the request, and buttons that post the decision. */
  const reviewPage = async (req: FastifyRequest<{ Params: { token: string }; Querystring: { lang?: string } }>, reply: FastifyReply, decision?: 'approve' | 'reject') => {
    const hit = await findByToken(req.params.token.slice(0, 100));
    const p = hit ? await getPortalSettings(hit.request.tenantId) : null;
    const locale = guestLocale(req, req.query.lang, p?.languages ?? Object.keys(guestStrings));
    const g = guestStrings[locale];
    const path = req.url.split('?')[0];
    if (!hit || !p) return html(reply, renderMessage(locale, g.approverExpiredTitle, g.approverExpiredBody), 410);
    const opts = { design: designFor(p), languages: p.languages, path, designedBy: await designedByFor(p.tenantId) };
    let request = hit.request;

    if (decision) {
      const decided = await decide(request.id, decision === 'approve' ? 'approved' : 'rejected', hit.approver);
      if (decided) {
        await audit(req, decision === 'approve' ? 'access.approved' : 'access.rejected', { request: decided.id, clientMac: decided.clientMac, by: hit.approver, via: 'email' }, decided.tenantId);
        if (decided.status === 'approved') {
          const granted = await grantRequestedVisit(decided);
          if (!granted.ok) req.log.info({ request: decided.id, error: granted.error }, 'approved device not connected yet; it is when the guest checks back');
          return html(reply, renderMessage(locale, g.approverApprovedTitle, g.approverApprovedBody, opts));
        }
        return html(reply, renderMessage(locale, g.approverRejectedTitle, g.approverRejectedBody, opts));
      }
      // Someone else was first, or the request expired meanwhile: show how it stands now
      request = (await findByToken(req.params.token.slice(0, 100)))?.request ?? request;
    }

    const status = viewStatus(request);
    if (status === 'expired') return html(reply, renderMessage(locale, g.approverExpiredTitle, g.approverExpiredBody, opts), 410);
    const details = renderDetails([
      [g.name, request.name],
      [g.email, request.email],
      [g.approvalMessage, request.message],
      [g.approverNetwork, request.ssid],
      [g.approverDevice, request.clientMac],
      [g.approverRequested, formatDateTime(locale, request.createdAt)],
    ]);
    if (status === 'pending') {
      const action = `${esc(path)}?lang=${locale}`;
      const buttons = `<form method="post" action="${action}"><button class="cp-btn" type="submit" name="decision" value="approve">${esc(g.approverApprove)}</button><button class="cp-btn cp-btn-outline" style="margin-top:10px" type="submit" name="decision" value="reject">${esc(g.approverReject)}</button></form>`;
      return html(reply, renderMessage(locale, g.approverTitle, g.approverBody, { ...opts, extra: details + buttons }));
    }
    const title = status === 'approved' ? g.approverApprovedTitle : status === 'rejected' ? g.approverRejectedTitle : g.approverTitle;
    const decided = fill(g.approverDecided, { by: request.decidedBy ?? '—', time: request.decidedAt ? formatDateTime(locale, request.decidedAt) : '—' });
    return html(reply, renderMessage(locale, title, decided, { ...opts, extra: details }));
  };

  // The link only shows the request; deciding is a POST, so link scanners in mail filters cannot decide
  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/approval/:token', (req, reply) => reviewPage(req, reply));
  app.post<{ Params: { token: string }; Querystring: { lang?: string }; Body: { decision?: string } }>(
    '/portal/approval/:token',
    // Per link, not per IP: approvers in one office share an address. The tokens cannot be guessed.
    { config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `approval:${(req.params as { token?: string }).token ?? req.ip}` } } },
    (req, reply) => {
      const d = req.body?.decision;
      return reviewPage(req, reply, d === 'approve' || d === 'reject' ? d : undefined);
    },
  );

  // ── E-mail confirmation: short access until the guest clicks the link in the e-mail ──

  /** "Check your mail": how long the short access still runs, and a button to send the e-mail again. */
  app.get<{ Params: { token: string }; Querystring: { lang?: string; sent?: string } }>('/portal/:token/verify', async (req, reply) => {
    const s = await loadSession(req.params.token);
    if (!s) return expired(reply, guestLocale(req, req.query.lang, Object.keys(guestStrings)));
    if (s.status === 'authorized' && s.accessUntil && s.accessUntil > new Date()) return reply.redirect(`/portal/${s.token}/done`, 303);
    const p = await getPortalSettings(s.tenantId);
    const locale = guestLocale(req, req.query.lang ?? s.locale, p.languages);
    const g = guestStrings[locale];
    const path = `/portal/${s.token}`;
    if (!verifyOpen(s) || !s.email) return reply.redirect(`${path}?lang=${locale}`, 303);
    const minutes = Math.max(0, Math.ceil((s.emailVerifyUntil!.getTime() - Date.now()) / 60_000));
    const notes: Record<string, [string, string]> = {
      '1': ['cp-note', g.verifyResent],
      wait: ['cp-alert', g.verifyResendWait],
      limit: ['cp-alert', g.verifyResendLimit],
      failed: ['cp-alert', g.verifyMailFailed],
    };
    const note = req.query.sent ? notes[req.query.sent] : undefined;
    const canResend = s.emailVerifySentCount < VERIFY_MAX_MAILS;
    const form = canResend
      ? `<form method="post" action="${esc(path)}/verify/resend" class="cp-solo" style="margin-top:14px"><input type="hidden" name="lang" value="${locale}"><button class="cp-btn cp-btn-outline" type="submit">${esc(g.verifyResend)}</button></form>`
      : '';
    const extra = `${note ? `<p class="${note[0]}" role="status">${esc(note[1])}</p>` : ''}${form}`;
    // Refreshes by itself, so the page moves on once the link was clicked on this or another device
    return html(
      reply,
      renderMessage(locale, g.verifyPendingTitle, fill(g.verifyPendingBody, { email: s.email, minutes }), {
        ...(await pageOpts(p, `${path}/verify`)),
        extra,
        refresh: { seconds: 15, url: `${path}/verify?lang=${locale}` },
      }),
    );
  });

  app.post<{ Params: { token: string }; Body: { lang?: string } }>(
    '/portal/:token/verify/resend',
    // Per guest page, like the sign-in form that sends the first mail: all guests of a hotel share one IP, and a per-IP
    // limit would let one guest's clicks block the others. The per-session limits below (3 mails, 60 s apart) do the real work.
    { config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: (req: FastifyRequest) => `resend:${(req.params as { token?: string }).token ?? req.ip}` } } },
    async (req, reply) => {
      const s = await loadSession(req.params.token);
      if (!s) return expired(reply, guestLocale(req, req.body?.lang, Object.keys(guestStrings)));
      const p = await getPortalSettings(s.tenantId);
      const locale = guestLocale(req, req.body?.lang ?? s.locale, p.languages);
      const back = (sent: string) => reply.redirect(`/portal/${s.token}/verify?lang=${locale}&sent=${sent}`, 303);
      if (!verifyOpen(s) || !s.email) return reply.redirect(`/portal/${s.token}?lang=${locale}`, 303);
      if (s.emailVerifySentCount >= VERIFY_MAX_MAILS || (await verifyMailsByDevice(s)) >= VERIFY_DEVICE_MAX_MAILS) return back('limit');
      const g = schema.guestSessions;
      const token = randomToken();
      // Only when the limits still hold at this moment, so two quick clicks send one mail
      const [claimed] = await db
        .update(g)
        .set({ emailVerifyTokenHash: sha256(token), emailVerifySentAt: new Date(), emailVerifySentCount: sql`${g.emailVerifySentCount} + 1` })
        .where(
          and(
            eq(g.id, s.id),
            isNull(g.emailVerifiedAt),
            lt(g.emailVerifySentCount, VERIFY_MAX_MAILS),
            or(isNull(g.emailVerifySentAt), lt(g.emailVerifySentAt, new Date(Date.now() - VERIFY_RESEND_GAP_MS))),
          ),
        )
        .returning({ id: g.id });
      if (!claimed) return back('wait');
      const ok = await sendVerifyMail(s, token, { name: s.name, email: s.email, locale, minutes: p.auth.emailVerifyMinutes });
      if (!ok) req.log.error({ session: s.id }, 'e-mail confirmation could not be sent again');
      return back(ok ? '1' : 'failed');
    },
  );

  /** The link in the e-mail: GET only shows a button (mail scanners open links), POST confirms. */
  const verifyPage = async (req: FastifyRequest<{ Params: { token: string }; Querystring: { lang?: string } }>, reply: FastifyReply, confirm: boolean) => {
    const g = schema.guestSessions;
    const hash = sha256(req.params.token.slice(0, 100));
    const fresh = and(eq(g.emailVerifyTokenHash, hash), isNull(g.emailVerifiedAt), gt(g.emailVerifySentAt, new Date(Date.now() - VERIFY_TOKEN_TTL_MS)));
    // POST confirms in one statement (one confirmation per link, also when clicked twice at the same time); GET only looks
    const s = confirm
      ? (await db.update(g).set({ emailVerifiedAt: new Date(), emailVerifyTokenHash: null }).where(fresh).returning())[0]
      : await db.query.guestSessions.findFirst({ where: fresh });
    const p = s ? await getPortalSettings(s.tenantId) : null;
    const locale = guestLocale(req, req.query.lang, p?.languages ?? Object.keys(guestStrings));
    const gs = guestStrings[locale];
    const path = req.url.split('?')[0];
    const opts = p ? { design: designFor(p), languages: p.languages, path, designedBy: await designedByFor(p.tenantId) } : {};
    const gone = () => html(reply, renderMessage(locale, gs.verifyExpiredTitle, gs.verifyExpiredBody, opts), 404);
    if (!s || !p || !s.email) return gone();
    if (!confirm) {
      const form = `<form method="post" action="${esc(path)}?lang=${locale}"><button class="cp-btn" type="submit">${esc(gs.verifyConfirm)}</button></form>`;
      return html(reply, renderMessage(locale, gs.verifyConfirmTitle, fill(gs.verifyConfirmBody, { email: s.email }), { ...opts, extra: form }));
    }
    req.log.info({ session: s.id }, 'guest e-mail address confirmed');
    if (s.status === 'authorized' && s.accessUntil && s.accessUntil > new Date()) {
      return html(reply, renderMessage(locale, gs.verifyDoneTitle, gs.verifyDoneBody, opts));
    }
    // Normal access now, with the portal's own limits; the marketing contact and webhook follow from here
    const result = await authorizeSession(s, {
      retries: 1,
      settings: p,
      // Device gone: the address stays confirmed and the session is not "failed"
      keepStatusOnFailure: true,
      record: { method: 'email', locale: s.locale, email: s.email, name: s.name, phone: s.phone, marketingOptIn: s.marketingOptIn },
    });
    if (!result.ok) {
      // Address confirmed, but the device left the network: the next sign-in skips the confirmation
      req.log.info({ session: s.id, error: result.error }, 'confirmed guest not connected; the device is no longer on the network');
      return html(reply, renderMessage(locale, gs.verifyDoneTitle, gs.verifyReconnectBody, opts));
    }
    if (p.auth.welcomeMail && s.email) {
      void sendGuestMail('guestWelcome', s.tenantId, s.email, normalizeLocale(s.locale) ?? locale, { name: s.name ?? '', email: s.email, validUntil: result.session.accessUntil });
    }
    return html(reply, renderMessage(locale, gs.verifyDoneTitle, gs.verifyDoneBody, opts));
  };
  // Per link, not per IP: guests confirm from the shared guest Wi-Fi. The tokens cannot be guessed.
  const verifyLimit = { config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: (req: FastifyRequest) => `verify:${(req.params as { token?: string }).token ?? req.ip}` } } };
  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/verify/:token', (req, reply) => verifyPage(req, reply, false));
  app.post<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/verify/:token', verifyLimit, (req, reply) => verifyPage(req, reply, true));

  // ── Privacy: guests ask for their data to be erased (GDPR art. 17) ──

  const privacyTenant = async (req: FastifyRequest, slug?: string) => {
    if (slug) {
      const t = await db.query.tenants.findFirst({ where: eq(schema.tenants.slug, slug.slice(0, 80)), columns: { id: true } });
      return t?.id ?? null;
    }
    return (await hostnameTenant(req.hostname)).tenantId ?? null;
  };

  const privacyPage = async (req: FastifyRequest, reply: FastifyReply, tenantId: string | null, lang: string | undefined, view: 'form' | 'sent', error?: string) => {
    if (!tenantId) {
      const locale = guestLocale(req, lang, Object.keys(guestStrings));
      return html(reply, renderMessage(locale, t(locale, 'portal.unknownTitle'), t(locale, 'portal.unknownBody')), 404);
    }
    const p = await getPortalSettings(tenantId);
    const locale = guestLocale(req, lang, p.languages);
    const g = guestStrings[locale];
    const path = req.url.split('?')[0];
    const opts = { design: designFor(p), languages: p.languages, path, designedBy: await designedByFor(tenantId) };
    if (view === 'sent') return html(reply, renderMessage(locale, g.privacySentTitle, g.privacySentBody, opts));
    const form = `<form method="post" action="${esc(path)}" class="cp-panel cp-solo" style="margin-top:14px">${error ? `<p class="cp-alert" role="alert">${esc(error)}</p>` : ''}<input type="hidden" name="lang" value="${locale}"><label class="cp-field"><span>${esc(g.email)}</span><input class="cp-input" type="email" name="email" required autocomplete="email" maxlength="254"></label><button class="cp-btn" type="submit">${esc(g.privacyRequest)}</button></form>`;
    return html(reply, renderMessage(locale, g.privacyTitle, g.privacyIntro, { ...opts, extra: form }), error ? 400 : 200);
  };

  const privacyLimit = { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } };
  const requestErase = async (req: FastifyRequest<{ Body: { email?: string; lang?: string } }>, reply: FastifyReply, slug?: string) => {
    const tenantId = await privacyTenant(req, slug);
    const email = clean(req.body?.email, 254).toLowerCase();
    if (!tenantId) return privacyPage(req, reply, null, req.body?.lang, 'form');
    const p = await getPortalSettings(tenantId);
    const locale = guestLocale(req, req.body?.lang, p.languages);
    if (!EMAIL_RE.test(email)) return privacyPage(req, reply, tenantId, locale, 'form', guestStrings[locale].emailInvalid);
    // The same answer whether or not we know the address, so nobody can test addresses here
    if (await knowsEmail(tenantId, email)) {
      const token = await createPrivacyRequest(tenantId, email);
      const origin = (await tenantPortalOrigin(tenantId)) ?? (await adminBaseUrl());
      void sendGuestMail('guestPrivacy', tenantId, email, locale, { name: '', email, validUntil: null, actionUrl: `${origin}/portal/privacy/confirm/${token}?lang=${locale}` });
    }
    return privacyPage(req, reply, tenantId, locale, 'sent');
  };
  app.get<{ Querystring: { lang?: string } }>('/portal/privacy', async (req, reply) => privacyPage(req, reply, await privacyTenant(req), req.query.lang, 'form'));
  app.post<{ Body: { email?: string; lang?: string } }>('/portal/privacy', privacyLimit, (req, reply) => requestErase(req, reply));
  app.get<{ Params: { slug: string }; Querystring: { lang?: string } }>('/portal/privacy/:slug', async (req, reply) => privacyPage(req, reply, await privacyTenant(req, req.params.slug), req.query.lang, 'form'));
  app.post<{ Params: { slug: string }; Body: { email?: string; lang?: string } }>('/portal/privacy/:slug', privacyLimit, (req, reply) => requestErase(req, reply, req.params.slug));

  // The link in the e-mail shows a button; the erase itself is a POST, so link scanners cannot trigger it
  const confirmPage = async (req: FastifyRequest<{ Params: { token: string }; Querystring: { lang?: string } }>, reply: FastifyReply, erase: boolean) => {
    const r = await findPrivacyRequest(req.params.token.slice(0, 100));
    const p = r ? await getPortalSettings(r.tenantId) : null;
    const locale = guestLocale(req, req.query.lang, p?.languages ?? Object.keys(guestStrings));
    const g = guestStrings[locale];
    const opts = p ? { design: designFor(p), languages: p.languages, path: req.url.split('?')[0], designedBy: await designedByFor(p.tenantId) } : {};
    if (!r || r.expired || r.status !== 'pending' || !r.email) return html(reply, renderMessage(locale, g.privacyExpiredTitle, g.privacyExpiredBody, opts), 410);
    if (!erase) {
      const form = `<form method="post" action="${esc(req.url.split('?')[0])}?lang=${locale}"><button class="cp-btn" type="submit">${esc(g.privacyConfirm)}</button></form>`;
      return html(reply, renderMessage(locale, g.privacyConfirmTitle, g.privacyConfirmBody, { ...opts, extra: form }));
    }
    const result = await completePrivacyRequest(r.id);
    if (result) await audit(req, 'privacy.erased', { sessions: result.sessions, via: 'guest', providerError: result.providerError }, r.tenantId);
    return html(reply, renderMessage(locale, g.privacyDoneTitle, g.privacyDoneBody, opts));
  };
  app.get<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/privacy/confirm/:token', (req, reply) => confirmPage(req, reply, false));
  app.post<{ Params: { token: string }; Querystring: { lang?: string } }>('/portal/privacy/confirm/:token', privacyLimit, (req, reply) => confirmPage(req, reply, true));
}
