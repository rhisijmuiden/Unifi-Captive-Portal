import type { LoginMethod } from '@shared/portalDesign';
import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, CalendarCheck, Copy, Download, MailQuestion, Search, SearchX, Trash2, UserCheck, Wifi, X } from 'lucide-react';
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { Segmented, useConfirm } from '../components/controls';
import { Badge, Button, Card, EmptyState, Input, PageHeader, Spinner, cx } from '../components/ui';
import { api } from '../lib/api';
import { formatDate, formatNumber } from '../lib/format';
import { useTenantScope } from '../lib/tenant';

type Guest = {
  id: string;
  clientMac: string;
  apMac: string | null;
  ssid: string | null;
  status: 'pending' | 'authorized' | 'failed';
  error: string | null;
  locale: string | null;
  siteName: string | null;
  createdAt: string;
  authorizedAt: string | null;
  accessUntil: string | null;
  method: LoginMethod | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  marketingOptIn: boolean;
  voucherCode: string | null;
  packageName: string | null;
  emailVerifiedAt?: string | null;
  emailVerifyUntil?: string | null;
};

type GuestPage = {
  guests: Guest[];
  nextCursor?: string | null;
  total?: number;
  /** The count stopped at the server's cap: there are more matches than `total`. */
  totalCapped?: boolean;
  stats: { today: number; active: number; unverified?: number };
};

const statuses = ['all', 'online', 'unverified', 'pending', 'failed', 'expired'] as const;
type StatusFilter = (typeof statuses)[number];
const isStatus = (v: string | null): v is StatusFilter => statuses.includes(v as StatusFilter);
const isDay = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A guest who signed up by e-mail and has not clicked the confirmation link (yet). */
const awaitingConfirmation = (g: Guest) => Boolean(g.emailVerifyUntil && !g.emailVerifiedAt);

/** [start, end) of the search term in plain text, case-insensitive. */
function textRange(text: string, q: string): [number, number] | null {
  const needle = q.trim().toLowerCase();
  if (!needle) return null;
  const i = text.toLowerCase().indexOf(needle);
  return i < 0 ? null : [i, i + needle.length];
}

/** [start, end) of a MAC fragment typed in any notation (aa:bb, aa-bb, aabb.ccdd, aabbcc), ignoring separators. */
function macRange(mac: string, q: string): [number, number] | null {
  const term = q.trim();
  if (!/^[0-9a-f:.\-\s]+$/i.test(term)) return textRange(mac, q);
  const hex = term.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length < 4) return textRange(mac, q);
  const positions = [...mac].flatMap((c, i) => (/[0-9a-f]/i.test(c) ? [i] : []));
  const at = positions.map((i) => mac[i]).join('').toLowerCase().indexOf(hex);
  return at < 0 ? null : [positions[at], positions[at + hex.length - 1] + 1];
}

/** Marks the matched part with React text nodes, never with raw HTML. */
function Highlight({ text, q, mac }: { text: string; q: string; mac?: boolean }) {
  const range = q ? (mac ? macRange(text, q) : textRange(text, q)) : null;
  if (!range) return <>{text}</>;
  const [s, e] = range;
  return (
    <>
      {text.slice(0, s)}
      <mark className="rounded-[3px] bg-koraal/25 px-px text-ink">{text.slice(s, e)}</mark>
      {text.slice(e)}
    </>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const copy = () =>
    navigator.clipboard
      .writeText(value)
      .then(() => toast.success(t('guests.copiedValue', { value })))
      .catch(() => toast.error(t('guests.copyFailed')));
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label}
      title={label}
      className="inline-grid size-7 shrink-0 place-items-center rounded-md text-muted transition hover:bg-sunken hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-koraal"
    >
      <Copy className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function Tile({ icon, label, value, active, onClick, hint }: { icon: ReactNode; label: string; value: ReactNode; active: boolean; onClick: () => void; hint: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={hint}
      className={cx(
        'group rounded-2xl border bg-raised p-5 text-left shadow-card transition hover:border-koraal/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-koraal',
        active ? 'border-koraal ring-4 ring-koraal/15' : 'border-line',
      )}
    >
      <span className="grid size-10 place-items-center rounded-xl bg-koraal/12 text-accent">{icon}</span>
      <p className="display mt-4 text-3xl tabular-nums">{value}</p>
      <p className="text-sm text-muted group-hover:text-ink">{label}</p>
    </button>
  );
}

type SearchHandle = { focus: () => void; clear: () => void };

/**
 * The search box keeps what is typed to itself and hands it on after a short pause, so a keystroke
 * re-renders only this box and not the whole guest list.
 */
function GuestSearch({ q, onSearch, handle }: { q: string; onSearch: (q: string) => void; handle: Ref<SearchHandle> }) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(q);
  const written = useRef(q);
  // The address bar changed by itself (back button, a tile, "clear filters"): show that
  useEffect(() => {
    if (q !== written.current) {
      written.current = q;
      setText(q);
    }
  }, [q]);
  useEffect(() => {
    if (text === written.current) return;
    const id = setTimeout(() => {
      written.current = text;
      onSearch(text);
    }, 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  const reset = () => {
    setText('');
    written.current = '';
  };
  const clear = () => {
    reset();
    onSearch('');
    inputRef.current?.focus();
  };
  // "Clear filters" on the page empties the box too, also text that was not handed on yet
  useImperativeHandle(handle, () => ({ focus: () => inputRef.current?.focus(), clear: reset }), []);

  // "/" focuses the search box from anywhere on the page
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div>
      <label htmlFor="guest-search" className="sr-only">
        {t('guests.searchLabel')}
      </label>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-4 size-5 -translate-y-1/2 text-muted" aria-hidden="true" />
        <Input
          ref={inputRef}
          id="guest-search"
          type="search"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={120}
          aria-describedby="guest-search-hint"
          placeholder={t('guests.searchPlaceholder')}
          className="h-12 pr-14 pl-12 text-base [&::-webkit-search-cancel-button]:appearance-none"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && text) {
              e.preventDefault();
              clear();
            }
          }}
        />
        <div className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center">
          {text ? (
            <button type="button" onClick={clear} aria-label={t('guests.clearSearch')} title={t('guests.clearSearch')} className="grid size-9 place-items-center rounded-lg text-muted transition hover:bg-sunken hover:text-ink focus-visible:outline-2 focus-visible:outline-koraal">
              <X className="size-4" aria-hidden="true" />
            </button>
          ) : (
            <kbd className="mr-1 hidden h-6 min-w-6 place-items-center rounded-md border border-line bg-sunken px-1.5 font-mono text-xs text-muted sm:grid" aria-hidden="true">
              /
            </kbd>
          )}
        </div>
      </div>
      <p id="guest-search-hint" className="mt-2 text-xs text-muted">
        {t('guests.searchHint')}
      </p>
    </div>
  );
}

/**
 * One guest. Memoised: typing in the search box, a background refetch with the same data or "load more"
 * does not re-render the rows that are already there. `now` is the time of the last fetch.
 */
const GuestRow = memo(function GuestRow({ g, q, now, canManage, onRemove }: { g: Guest; q: string; now: number; canManage: boolean; onRemove: (id: string) => void }) {
  const { t } = useTranslation();
  const statusBadge = (g: Guest) => {
    if (awaitingConfirmation(g)) {
      const running = new Date(g.emailVerifyUntil!).getTime() > now;
      return (
        <>
          <Badge tone="accent">
            <MailQuestion className="size-3" aria-hidden="true" />
            {t('guests.awaiting')}
          </Badge>
          <p className="mt-1 text-xs text-muted">{running ? t('guests.awaitingUntil', { time: formatDate(g.emailVerifyUntil) }) : t('guests.awaitingEnded')}</p>
        </>
      );
    }
    if (g.status === 'authorized' && g.accessUntil && new Date(g.accessUntil).getTime() > now) return <Badge tone="online">{t('guests.online')}</Badge>;
    if (g.status === 'authorized') return <Badge>{t('guests.expired')}</Badge>;
    if (g.status === 'failed') return <Badge tone="offline">{t('guests.failed')}</Badge>;
    return <Badge tone="warning">{t('guests.pending')}</Badge>;
  };

  const email = (g: Guest, primary: boolean) =>
    g.email && (
      <span className={cx('flex min-w-0 items-center gap-1', primary ? 'font-medium' : 'text-xs text-muted')}>
        <span className="truncate">
          <Highlight text={g.email} q={q} />
        </span>
        {g.emailVerifiedAt && (
          <span className="inline-flex shrink-0 text-online" title={t('guests.confirmedAt', { time: formatDate(g.emailVerifiedAt) })}>
            <BadgeCheck className="size-4" aria-hidden="true" />
            <span className="sr-only">{t('guests.confirmed')}</span>
          </span>
        )}
        <CopyButton value={g.email} label={t('guests.copyEmail')} />
      </span>
    );

  return (
    <tr className="align-top transition hover:bg-sunken/50">
      <td className="max-w-[18rem] px-4 py-3 sm:max-w-sm sm:px-6">
        {g.name ? (
          <p className="truncate font-medium">
            <Highlight text={g.name} q={q} />
          </p>
        ) : (
          !g.email && <p className="text-muted italic">{t('guests.anonymous')}</p>
        )}
        {email(g, !g.name)}
        {g.phone && (
          <p className="text-xs text-muted">
            <Highlight text={g.phone} q={q} />
          </p>
        )}
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted">
          <span className="font-mono">
            <Highlight text={g.clientMac} q={q} mac />
          </span>
          <CopyButton value={g.clientMac} label={t('guests.copyMac')} />
          {g.ssid && <span className="truncate">· {g.ssid}</span>}
        </p>
      </td>
      <td className="px-4 py-3 sm:px-6">
        {statusBadge(g)}
        {g.status === 'failed' && g.error && (
          <p className="mt-1 max-w-xs truncate text-xs text-muted" title={g.error}>
            {g.error}
          </p>
        )}
        <p className="mt-1 text-xs text-muted lg:hidden">{formatDate(g.createdAt)}</p>
      </td>
      <td className="hidden px-6 py-3 sm:table-cell">
        {g.method ? <Badge tone="info">{t(`guests.methods.${g.method}`)}</Badge> : '—'}
        {g.voucherCode && <p className="mt-1 font-mono text-xs text-muted">{g.voucherCode}</p>}
        {g.packageName && <p className="mt-1 text-xs text-muted">{g.packageName}</p>}
        {g.marketingOptIn && <p className="mt-1 text-xs text-online">{t('guests.optIn')}</p>}
      </td>
      <td className="hidden px-6 py-3 text-muted md:table-cell">{g.siteName ?? '—'}</td>
      <td className="hidden px-6 py-3 whitespace-nowrap text-muted lg:table-cell">{formatDate(g.createdAt)}</td>
      <td className="hidden px-6 py-3 whitespace-nowrap text-muted lg:table-cell">{formatDate(g.accessUntil)}</td>
      <td className="px-4 py-3 text-right sm:px-6">
        {canManage && (
          <Button variant="ghost" size="sm" aria-label={t('guests.remove')} title={t('guests.remove')} onClick={() => onRemove(g.id)}>
            <Trash2 className="size-4" />
          </Button>
        )}
      </td>
    </tr>
  );
});

export function GuestsPage() {
  const { t } = useTranslation();
  const scope = useTenantScope();
  const qc = useQueryClient();
  const [confirmDialog, ask] = useConfirm();
  const searchRef = useRef<SearchHandle>(null);

  // Filters live in the address bar, so a search can be shared or bookmarked
  const [params, setParams] = useSearchParams();
  const q = (params.get('q') ?? '').slice(0, 120);
  const status: StatusFilter = isStatus(params.get('status')) ? (params.get('status') as StatusFilter) : 'all';
  const from = isDay(params.get('from'));
  const to = isDay(params.get('to'));
  const filtered = Boolean(q.trim() || status !== 'all' || from || to);

  const update = (patch: Record<string, string>) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        for (const [k, v] of Object.entries(patch)) {
          if (v && !(k === 'status' && v === 'all')) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );

  // The search box hands on its text after a short pause; `update` only uses the functional setParams, so no stale values
  const search = useCallback((text: string) => update({ q: text }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const clearAll = () => {
    searchRef.current?.clear();
    setParams(new URLSearchParams(), { replace: true });
  };

  const query = (extra: Record<string, string>) => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (status !== 'all') p.set('status', status);
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return p.toString();
  };

  const guests = useInfiniteQuery({
    queryKey: ['guests', scope.tenantId, q.trim(), status, from, to],
    queryFn: ({ pageParam }) => api.get<GuestPage>(`/guests?${query(pageParam ? { cursor: pageParam, limit: '50' } : { limit: '50' })}`),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor || undefined,
    placeholderData: keepPreviousData,
    enabled: Boolean(scope.tenantId),
    // An infinite query refetches every loaded page, one after the other: refresh only while one page is shown
    refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) > 1 ? false : 30_000),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/guests/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['guests'] });
      toast.success(t('guests.removed'));
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // Stable while the data is the same (structural sharing), so the memoised rows can skip rendering
  const rows = useMemo(() => guests.data?.pages.flatMap((p) => p.guests) ?? [], [guests.data]);
  const first = guests.data?.pages[0];
  const total = first?.total ?? rows.length;
  const totalText = `${formatNumber(total)}${first?.totalCapped ? '+' : ''}`;
  const stats = first?.stats;

  // Stable for the memoised rows; the confirm dialog's `ask` changes with every render, so it is read from a ref
  const askRef = useRef(ask);
  askRef.current = ask;
  const removeGuest = remove.mutate;
  const onRemove = useCallback(async (id: string) => (await askRef.current(t('guests.confirmRemove'))) && removeGuest(id), [t, removeGuest]);

  const exportCsv = () => location.assign(`/api/guests?${query({ format: 'csv' })}`);

  const tiles = (
    <div className="grid gap-4 sm:grid-cols-3">
      <Tile icon={<Wifi className="size-5" />} label={t('guests.activeNow')} value={stats ? formatNumber(stats.active) : '—'} active={status === 'online'} hint={t('guests.tileFilter')} onClick={() => update({ status: status === 'online' ? 'all' : 'online' })} />
      <Tile
        icon={<CalendarCheck className="size-5" />}
        label={t('guests.today')}
        value={stats ? formatNumber(stats.today) : '—'}
        active={from === today() && to === today()}
        hint={t('guests.tileFilter')}
        onClick={() => (from === today() && to === today() ? update({ from: '', to: '' }) : update({ from: today(), to: today() }))}
      />
      <Tile
        icon={<MailQuestion className="size-5" />}
        label={t('guests.awaitingTile')}
        value={stats ? formatNumber(stats.unverified ?? 0) : '—'}
        active={status === 'unverified'}
        hint={t('guests.tileFilter')}
        onClick={() => update({ status: status === 'unverified' ? 'all' : 'unverified' })}
      />
    </div>
  );

  return (
    <>
      <PageHeader
        eyebrow={t('nav.insights')}
        title={t('guests.title')}
        description={t('guests.description')}
        actions={
          scope.canManage && (
            <Button variant="secondary" icon={<Download className="size-4" />} disabled={!total} title={t('guests.exportHint')} onClick={exportCsv}>
              {t('guests.export')}
            </Button>
          )
        }
      />

      {tiles}

      <Card className="mt-6">
        <div className="space-y-4 border-b border-line p-4 sm:p-6" role="search">
          <GuestSearch q={q} onSearch={search} handle={searchRef} />

          <div className="flex flex-wrap items-end gap-3">
            <div className="-mx-1 max-w-full min-w-0 flex-1 overflow-x-auto px-1 pb-1">
              <div className="min-w-max">
                <Segmented value={status} onChange={(v) => update({ status: v })} label={t('guests.statusFilter')} options={statuses.map((s) => ({ value: s, label: t(`guests.filter.${s}`) }))} />
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label htmlFor="guest-from" className="mb-1 block text-xs font-medium text-muted">
                  {t('guests.from')}
                </label>
                <Input id="guest-from" type="date" className="w-40" value={from} max={to || undefined} onChange={(e) => update({ from: e.target.value })} />
              </div>
              <div>
                <label htmlFor="guest-to" className="mb-1 block text-xs font-medium text-muted">
                  {t('guests.to')}
                </label>
                <Input id="guest-to" type="date" className="w-40" value={to} min={from || undefined} onChange={(e) => update({ to: e.target.value })} />
              </div>
              {filtered && (
                <Button variant="ghost" icon={<X className="size-4" />} onClick={clearAll}>
                  {t('guests.clearFilters')}
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className="flex min-h-11 items-center gap-2 px-4 py-3 text-sm sm:px-6" role="status" aria-live="polite">
          {guests.data && (
            <span className="font-medium tabular-nums">
              {filtered ? t('guests.matchCount', { count: total, n: totalText }) : t('guests.totalCount', { count: total, n: totalText })}
            </span>
          )}
          {guests.isFetching && !guests.isFetchingNextPage && <Spinner className="size-4" />}
        </div>

        {guests.isError && !guests.data ? (
          <p className="mx-4 mb-4 rounded-lg bg-offline/12 px-3 py-2 text-sm text-offline sm:mx-6">{(guests.error as Error).message}</p>
        ) : guests.isLoading ? (
          <div className="flex justify-center py-16">
            <Spinner />
          </div>
        ) : !rows.length ? (
          filtered ? (
            <EmptyState
              icon={<SearchX className="size-6" />}
              title={t('guests.noResults')}
              description={q.trim() ? t('guests.noResultsFor', { q: q.trim() }) : t('guests.noResultsHint')}
              action={
                <Button variant="secondary" onClick={clearAll}>
                  {t('guests.clearFilters')}
                </Button>
              }
            />
          ) : (
            <EmptyState icon={<UserCheck className="size-6" />} title={t('guests.empty')} description={t('guests.emptyHint')} />
          )
        ) : (
          <>
            <div className={cx('overflow-x-auto border-t border-line transition-opacity', guests.isPlaceholderData && 'opacity-60')}>
              <table className="w-full text-sm">
                <caption className="sr-only">{t('guests.title')}</caption>
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th scope="col" className="px-4 py-3 font-medium sm:px-6">{t('guests.colGuest')}</th>
                    <th scope="col" className="px-4 py-3 font-medium sm:px-6">{t('guests.colStatus')}</th>
                    <th scope="col" className="hidden px-6 py-3 font-medium sm:table-cell">{t('guests.colMethod')}</th>
                    <th scope="col" className="hidden px-6 py-3 font-medium md:table-cell">{t('guests.colSite')}</th>
                    <th scope="col" className="hidden px-6 py-3 font-medium lg:table-cell">{t('guests.colArrived')}</th>
                    <th scope="col" className="hidden px-6 py-3 font-medium lg:table-cell">{t('guests.colUntil')}</th>
                    <th scope="col" className="px-4 py-3 sm:px-6">
                      <span className="sr-only">{t('guests.colActions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {rows.map((g) => (
                    <GuestRow key={g.id} g={g} q={q} now={guests.dataUpdatedAt} canManage={scope.canManage} onRemove={onRemove} />
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-col items-center gap-3 border-t border-line px-6 py-5">
              <p className="text-xs text-muted tabular-nums">{t('guests.showing', { shown: formatNumber(rows.length), total: totalText })}</p>
              {guests.hasNextPage && (
                <Button variant="secondary" loading={guests.isFetchingNextPage} onClick={() => guests.fetchNextPage()}>
                  {t('guests.loadMore')}
                </Button>
              )}
            </div>
          </>
        )}
      </Card>
      {confirmDialog}
    </>
  );
}
