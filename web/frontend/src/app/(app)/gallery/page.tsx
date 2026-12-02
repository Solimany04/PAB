'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Empty, Loading, ProviderBadge, StatusBadge } from '@/components/ui';
import {
  GENERATION_STATUSES,
  PAGE_SIZE,
  PROVIDERS,
  TERMINAL_STATUSES,
  api,
  messageOf,
  type Device,
  type Generation,
  type GenerationFilters,
  type Paginated,
} from '@/lib/api';
import { STATUS_LABELS, providerLabel, timeAgo } from '@/lib/format';
import { useDashboardEvents } from '@/lib/events';
import { usePoll } from '@/lib/usePoll';

const FILTER_KEYS = ['search', 'provider', 'status', 'device', 'source'] as const;

function readFilters(params: URLSearchParams): GenerationFilters {
  const filters: GenerationFilters = {};
  for (const key of FILTER_KEYS) {
    const value = params.get(key);
    if (value) (filters as Record<string, string | number>)[key] = key === 'device' ? Number(value) : value;
  }
  const page = Number(params.get('page'));
  if (page > 1) filters.page = page;
  return filters;
}

function Tile({ generation: g }: { generation: Generation }) {
  const image = g.images[0];
  return (
    <Link href={`/gallery/${g.id}`} className="tile">
      <div className="tile-media">
        {image ? (

          <img src={image.url} alt={g.prompt} loading="lazy" />
        ) : (
          <div className="placeholder">
            {TERMINAL_STATUSES.has(g.status) ? null : <span className="spinner" aria-hidden />}
            <span>{g.status === 'failed' ? g.error_code || 'Failed' : STATUS_LABELS[g.status]}</span>
          </div>
        )}
      </div>
      <div className="tile-body">
        <p className="tile-prompt">{g.prompt}</p>
        <div className="row small">
          <ProviderBadge provider={g.provider} />
          <StatusBadge status={g.status} />
          <span className="muted">{timeAgo(g.created_at)}</span>
          {g.images.length > 1 ? <span className="muted">{g.images.length} images</span> : null}
        </div>
      </div>
    </Link>
  );
}

function Gallery() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = useMemo(() => readFilters(new URLSearchParams(params.toString())), [params]);
  const [data, setData] = useState<Paginated<Generation> | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [search, setSearch] = useState(filters.search ?? '');

  const load = useCallback(async () => {
    try {
      setData(await api.generations.list(filters));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [filters]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  useEffect(() => {
    api.devices.list().then(setDevices, () => setDevices([]));
  }, []);
  useEffect(() => setSearch(filters.search ?? ''), [filters.search]);

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const pending = data?.results.some((g) => !TERMINAL_STATUSES.has(g.status)) ?? false;
  // Pushed updates replace a shown job in place; a job not on this page (for example a
  // new one from Claude on the PC) triggers a reload so filters and paging stay right.
  useDashboardEvents(
    useCallback(
      (event) => {
        if (event.type !== 'generation.updated') return;
        const updated = event.generation;
        const current = dataRef.current;
        if (current?.results.some((g) => g.id === updated.id)) {
          setData({ ...current, results: current.results.map((g) => (g.id === updated.id ? updated : g)) });
        } else {
          void load();
        }
      },
      [load],
    ),
  );
  usePoll(load, api.mode === 'all' ? 3000 : 15000, pending);

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: key === 'page' });
  };

  // Debounce typing in the search box.
  useEffect(() => {
    if (search === (filters.search ?? '')) return;
    const id = setTimeout(() => setFilter('search', search.trim()), 350);
    return () => clearTimeout(id);

  }, [search]);

  const page = filters.page ?? 1;
  const pages = data ? Math.max(1, Math.ceil(data.count / PAGE_SIZE)) : 1;
  const filtered = FILTER_KEYS.some((k) => filters[k]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Gallery</h1>
          <p>Every image PAB made for you, from the web or from Claude on your PC.</p>
        </div>
        <Link href="/submit" className="btn btn-primary">
          New image
        </Link>
      </div>

      <div className="filters" role="search">
        <input type="search" placeholder="Search prompts" aria-label="Search prompts" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select aria-label="Provider" value={filters.provider ?? ''} onChange={(e) => setFilter('provider', e.target.value)}>
          <option value="">All providers</option>
          {PROVIDERS.map((p) => (
            <option key={p} value={p}>
              {providerLabel(p)}
            </option>
          ))}
        </select>
        <select aria-label="Status" value={filters.status ?? ''} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">Any status</option>
          {GENERATION_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <select aria-label="Device" value={filters.device ? String(filters.device) : ''} onChange={(e) => setFilter('device', e.target.value)}>
          <option value="">All devices</option>
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <select aria-label="Source" value={filters.source ?? ''} onChange={(e) => setFilter('source', e.target.value)}>
          <option value="">Web and PC</option>
          <option value="web">From the web</option>
          <option value="local">From Claude on PC</option>
        </select>
      </div>

      {error ? <Alert>{messageOf(error)}</Alert> : null}
      {!data && !error ? <Loading label="Loading images" /> : null}
      {data && !data.results.length ? (
        filtered ? (
          <Empty title="Nothing matches these filters">
            <Button variant="secondary" onClick={() => router.replace(pathname)}>
              Clear filters
            </Button>
          </Empty>
        ) : (
          <Empty title="No images yet">
            <p>Send a prompt to your PC, or generate an image from Claude with the cloud link on.</p>
            <Link href="/submit" className="btn btn-primary">
              New image
            </Link>
          </Empty>
        )
      ) : null}
      {data?.results.length ? (
        <>
          <p className="small muted">
            {data.count} {data.count === 1 ? 'job' : 'jobs'}
          </p>
          <div className="gallery">
            {data.results.map((g) => (
              <Tile key={g.id} generation={g} />
            ))}
          </div>
          {pages > 1 ? (
            <nav className="pager" aria-label="Pages">
              <Button variant="secondary" disabled={!data.previous} onClick={() => setFilter('page', String(page - 1))}>
                Previous
              </Button>
              <span className="muted">
                Page {page} of {pages}
              </span>
              <Button variant="secondary" disabled={!data.next} onClick={() => setFilter('page', String(page + 1))}>
                Next
              </Button>
            </nav>
          ) : null}
        </>
      ) : null}
    </>
  );
}

export default function GalleryPage() {
  return (
    <Suspense fallback={<Loading />}>
      <Gallery />
    </Suspense>
  );
}
