import { BlockList, isIP } from 'node:net';
import { lookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { Agent, fetch } from 'undici';
import { config } from '../config.js';
import type { Console } from '../db/schema.js';
import { decrypt } from '../lib/crypto.js';

/**
 * Client for the official UniFi Network Integration API (Network Application 9.1+).
 * A console is reached either through the UniFi Site Manager cloud connector
 * (api.ui.com, no open ports needed) or directly on its own address.
 */

export const SITE_MANAGER_URL = process.env.UNIFI_SITE_MANAGER_URL ?? 'https://api.ui.com';

export class UnifiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public reason?: 'notOwner' | 'integrationOnly' | 'rateLimited',
  ) {
    super(message);
  }
}

type Page<T> = { offset: number; limit: number; count: number; totalCount: number; data: T[] };
export type UnifiSite = { id: string; internalReference: string; name: string };
export type UnifiDevice = { id: string; macAddress: string; name?: string; model?: string; state?: string };
export type UnifiClient = { id: string; macAddress?: string; name?: string; type?: string; access?: { type?: string; authorized?: boolean } };
export type UnifiHost = { id: string; hardwareId?: string; type?: string; reportedState?: { hostname?: string; name?: string; hardware?: { name?: string; shortname?: string }; version?: string } };

export type GuestLimits = { timeLimitMinutes?: number | null; dataLimitMb?: number | null; downKbps?: number | null; upKbps?: number | null };

export type ConsoleTarget = Pick<Console, 'connection' | 'hostId' | 'baseUrl' | 'verifyTls'> & { apiKey: string };

/**
 * Addresses a direct console may never have: this server itself (loopback), "this network", link-local
 * (incl. cloud metadata at 169.254.169.254) and multicast/reserved. LAN (10/8, 172.16/12, 192.168/16),
 * CGNAT/Tailscale (100.64/10) and IPv6 ULA stay allowed: consoles are often reached on those.
 */
const blockedConsoleRanges = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blockedConsoleRanges.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['::', 127], ['::1', 128], ['fe80::', 10], ['ff00::', 8]] as const) blockedConsoleRanges.addSubnet(net, prefix, 'ipv6');

export function consoleAddressBlocked(address: string) {
  const host = address.replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host)?.[1];
  if (mapped) return blockedConsoleRanges.check(mapped, 'ipv4');
  const family = isIP(host);
  if (!family) return /^(localhost|.*\.localhost)$/i.test(host);
  return blockedConsoleRanges.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

/** Resolves like the system does but refuses blocked addresses; checked at connect time, so DNS cannot be switched afterwards. */
function consoleLookup(hostname: string, options: LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '');
    const list = addresses as LookupAddress[];
    if (!list.length || list.some((a) => consoleAddressBlocked(a.address))) return callback(Object.assign(new Error(`${hostname} resolves to an address that is not allowed for a console`), { code: 'EBLOCKED' }), '');
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

const directAgent = new Agent({ allowH2: false, connect: { lookup: consoleLookup as never } });
const insecureAgent = new Agent({ allowH2: false, connect: { rejectUnauthorized: false, lookup: consoleLookup as never } });

export const normalizeMac = (mac: string) =>
  mac
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
    .replace(/(..)(?=.)/g, '$1:');

export function targetFromConsole(c: Console): ConsoleTarget {
  return { connection: c.connection, hostId: c.hostId, baseUrl: c.baseUrl, verifyTls: c.verifyTls, apiKey: decrypt(c.apiKey) };
}

/**
 * Only the Integration API is used. Since November 2026 the Site Manager connector refuses
 * (403) every console path outside /proxy/{app}/integration/, so never add legacy-API fallbacks.
 */
function networkBase(t: ConsoleTarget) {
  if (t.connection === 'site_manager') {
    if (!t.hostId) throw new UnifiError('Missing Site Manager console id');
    return `${SITE_MANAGER_URL}/v1/connector/consoles/${encodeURIComponent(t.hostId)}/proxy/network/integration/v1`;
  }
  if (!t.baseUrl) throw new UnifiError('Missing console address');
  // An IP address in the URL skips the lookup above, so it is checked here (also for consoles saved earlier)
  if (consoleAddressBlocked(new URL(t.baseUrl).hostname)) throw new UnifiError('This console address is not allowed (this server itself or a link-local address); use the console\'s LAN or public address');
  return `${t.baseUrl.replace(/\/$/, '')}/proxy/network/integration/v1`;
}

/** Limits of AUTHORIZE_GUEST_ACCESS in the Integration API (Network 10.1 to 11.1 spec). */
export const UNIFI_LIMITS = { timeLimitMinutes: 1_000_000, dataUsageLimitMBytes: 1_048_576, rateLimitKbps: { min: 2, max: 100_000 } } as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds from a Retry-After header (seconds or HTTP date), capped so a guest is not kept waiting. */
export function retryAfterMs(header: string | null, capMs = 10_000) {
  if (!header) return 1_000;
  const secs = Number(header);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - Date.now();
  return Math.min(Math.max(Number.isFinite(ms) ? ms : 1_000, 250), capMs);
}

async function request<T>(url: string, apiKey: string, init: { method?: string; body?: unknown; insecure?: boolean; direct?: boolean } = {}, attempt = 0): Promise<T> {
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        'x-api-key': apiKey,
        accept: 'application/json',
        'user-agent': `captive-portal/${config.version}`,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      // Network releases before 11.1 could stall Integration API calls for up to ~40 s
      signal: AbortSignal.timeout(30_000),
      dispatcher: init.insecure ? insecureAgent : init.direct ? directAgent : undefined,
    });
  } catch (err) {
    throw new UnifiError(`Console unreachable: ${(err as Error).cause ? String((err as Error & { cause: Error }).cause.message) : (err as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = { message: text.slice(0, 200) };
  }
  if (!res.ok) {
    // Site Manager and consoles rate-limit; honour Retry-After once before giving up
    if (res.status === 429) {
      if (attempt === 0) {
        await sleep(retryAfterMs(res.headers.get('retry-after')));
        return request<T>(url, apiKey, init, 1);
      }
      throw new UnifiError('UniFi API rate limit reached, try again shortly', 429, 'rateLimited');
    }
    const msg = (body as { message?: string } | null)?.message ?? res.statusText;
    // A key of an invited admin (not the owner or the Fabric's organisation) is refused per console
    if (res.status === 403 && /owner/i.test(msg)) throw new UnifiError(`API key is not from the console owner (${msg})`, 403, 'notOwner');
    if (res.status === 403 && /integration/i.test(msg)) throw new UnifiError(`Site Manager only allows the Integration API (${msg})`, 403, 'integrationOnly');
    if (res.status === 401 || res.status === 403) throw new UnifiError(`API key rejected (${res.status})`, res.status);
    throw new UnifiError(`UniFi API ${res.status}: ${msg}`, res.status);
  }
  return body as T;
}

const call = <T>(t: ConsoleTarget, path: string, init: { method?: string; body?: unknown } = {}) =>
  request<T>(`${networkBase(t)}${path}`, t.apiKey, { ...init, direct: t.connection === 'direct', insecure: t.connection === 'direct' && !t.verifyTls });

async function all<T>(t: ConsoleTarget, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 200) {
    const sep = path.includes('?') ? '&' : '?';
    const page = await call<Page<T>>(t, `${path}${sep}offset=${offset}&limit=200`);
    out.push(...page.data);
    if (out.length >= page.totalCount || page.data.length === 0) return out;
  }
}

/**
 * Consoles on the Site Manager account or Fabric of this API key, for the "pick your console" list.
 * A Fabric can hold many consoles, so every page is fetched.
 */
export async function listSiteManagerHosts(apiKey: string) {
  const hosts: UnifiHost[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < 50; page++) {
    const qs = new URLSearchParams({ pageSize: '100', ...(nextToken ? { nextToken } : {}) });
    const res = await request<{ data: UnifiHost[]; nextToken?: string | null }>(`${SITE_MANAGER_URL}/v1/hosts?${qs}`, apiKey);
    hosts.push(...res.data);
    if (!res.nextToken || res.nextToken === nextToken || !res.data.length) break;
    nextToken = res.nextToken;
  }
  return hosts
    .filter((h) => !h.type || h.type === 'console' || h.type === 'network-server')
    .map((h) => ({
      id: h.id,
      name: h.reportedState?.name ?? h.reportedState?.hostname ?? h.id,
      model: h.reportedState?.hardware?.name ?? h.reportedState?.hardware?.shortname ?? null,
      version: h.reportedState?.version ?? null,
    }));
}

export const listSites = (t: ConsoleTarget) => all<UnifiSite>(t, '/sites');
export const listDevices = (t: ConsoleTarget, siteId: string) => all<UnifiDevice>(t, `/sites/${encodeURIComponent(siteId)}/devices`);

export async function findClient(t: ConsoleTarget, siteId: string, mac: string): Promise<UnifiClient | null> {
  const wanted = normalizeMac(mac);
  const base = `/sites/${encodeURIComponent(siteId)}/clients`;
  // Newer versions support filtering; older ones ignore or reject it, so fall back to scanning
  try {
    const page = await call<Page<UnifiClient>>(t, `${base}?filter=${encodeURIComponent(`macAddress.eq('${wanted}')`)}`);
    const hit = page.data.find((c) => c.macAddress && normalizeMac(c.macAddress) === wanted);
    if (hit) return hit;
  } catch (err) {
    if (!(err instanceof UnifiError) || err.status !== 400) throw err;
  }
  const clients = await all<UnifiClient>(t, base);
  return clients.find((c) => c.macAddress && normalizeMac(c.macAddress) === wanted) ?? null;
}

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(Math.round(v), min), max);

/** The request body for AUTHORIZE_GUEST_ACCESS; values outside UniFi's limits are clamped so the guest still gets in. */
export function guestAccessBody(limits: GuestLimits) {
  const body: Record<string, unknown> = { action: 'AUTHORIZE_GUEST_ACCESS' };
  const r = UNIFI_LIMITS.rateLimitKbps;
  if (limits.timeLimitMinutes) body.timeLimitMinutes = clamp(limits.timeLimitMinutes, 1, UNIFI_LIMITS.timeLimitMinutes);
  if (limits.dataLimitMb) body.dataUsageLimitMBytes = clamp(limits.dataLimitMb, 1, UNIFI_LIMITS.dataUsageLimitMBytes);
  // rx/tx are seen from the client: rx = download, tx = upload
  if (limits.downKbps) body.rxRateLimitKbps = clamp(limits.downKbps, r.min, r.max);
  if (limits.upKbps) body.txRateLimitKbps = clamp(limits.upKbps, r.min, r.max);
  return body;
}

export async function authorizeGuest(t: ConsoleTarget, siteId: string, clientId: string, limits: GuestLimits) {
  return call<unknown>(t, `/sites/${encodeURIComponent(siteId)}/clients/${encodeURIComponent(clientId)}/actions`, { method: 'POST', body: guestAccessBody(limits) });
}

/** Ends a guest's access on the console right away (Network 10.1+; 11.1 also applies it to offline guests). */
export async function unauthorizeGuest(t: ConsoleTarget, siteId: string, clientId: string) {
  return call<unknown>(t, `/sites/${encodeURIComponent(siteId)}/clients/${encodeURIComponent(clientId)}/actions`, {
    method: 'POST',
    body: { action: 'UNAUTHORIZE_GUEST_ACCESS' },
  });
}
