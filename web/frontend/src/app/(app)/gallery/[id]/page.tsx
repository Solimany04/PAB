'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Dialog, Loading, ProviderBadge, StatusBadge } from '@/components/ui';
import { ApiError, TERMINAL_STATUSES, api, messageOf, type Device, type Generation } from '@/lib/api';
import { METHOD_LABELS, durationBetween, formatBytes, formatDateTime, providerLabel } from '@/lib/format';
import { useDashboardEvents } from '@/lib/events';
import { usePoll } from '@/lib/usePoll';

function fileName(g: Generation, index: number, mime: string) {
  const ext = mime.split('/')[1]?.replace('svg+xml', 'svg') || 'png';
  return `pab-${g.provider}-${g.id}${index ? `-${index + 1}` : ''}.${ext}`;
}

export default function GenerationPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [g, setG] = useState<Generation | null>(null);
  const [device, setDevice] = useState<Device | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    try {
      setG(await api.generations.get(Number(id)));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!g || g.device === null) {
      setDevice(null);
      return;
    }
    api.devices.get(g.device).then(setDevice, () => setDevice(null));
  }, [g?.device]);

  const pending = g ? !TERMINAL_STATUSES.has(g.status) : false;
  // Pushed updates first; polling is the fallback (and the only source in demo mode).
  useDashboardEvents(
    useCallback(
      (event) => {
        if (event.type === 'generation.updated' && event.generation.id === Number(id)) setG(event.generation);
        if (event.type === 'device.updated' && event.device.id === g?.device) setDevice(event.device);
      },
      [id, g?.device],
    ),
  );
  usePoll(load, api.mode === 'all' ? 2000 : 10000, pending);

  async function act(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!g) return error ? <Alert>{messageOf(error)}</Alert> : <Loading label="Loading job" />;

  return (
    <>
      <div className="page-head">
        <div>
          <p>
            <Link href="/gallery">Gallery</Link> / Job {g.id}
          </p>
          <h1>{g.images.length ? 'Image' : 'Job'} details</h1>
        </div>
        <div className="row">
          <Link href={`/submit?from=${g.id}`} className="btn btn-secondary">
            Use this prompt
          </Link>
          {pending ? (
            <Button
              variant="secondary"
              busy={busy}
              onClick={() =>
                act(async () => {
                  try {
                    setG(await api.generations.cancel(g.id));
                  } catch (err) {
                    // 409: it ended meanwhile. Show its final state instead of an error.
                    if (err instanceof ApiError && err.status === 409) await load();
                    else throw err;
                  }
                })
              }
            >
              Cancel job
            </Button>
          ) : null}
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete
          </Button>
        </div>
      </div>

      {error ? <Alert>{messageOf(error)}</Alert> : null}

      <div className="detail">
        <div className="detail-media">
          {g.images.length ? (
            g.images.map((image, i) => (
              <figure key={image.id} style={{ margin: 0 }}>
                
                <img src={image.url} alt={g.prompt} width={image.width} height={image.height} style={{ height: 'auto' }} />
                <figcaption className="row small muted" style={{ justifyContent: 'space-between', marginTop: 6 }}>
                  <span>
                    {image.width} x {image.height}, {formatBytes(image.size_bytes)}, {METHOD_LABELS[image.method] ?? image.method}
                  </span>
                  <a className="btn btn-secondary" href={image.url} download={fileName(g, i, image.mime_type)} target="_blank" rel="noreferrer">
                    Download
                  </a>
                </figcaption>
                {image.method === 'displayed' ? (
                  <Alert kind="warning">This is the displayed copy, not the full-size file. Run diagnose_page for {providerLabel(g.provider)} on the PC.</Alert>
                ) : null}
              </figure>
            ))
          ) : (
            <div className="card empty">
              {g.status === 'failed' ? (
                <>
                  <h3>The job failed</h3>
                  <p className="mono">{g.error_code}</p>
                  <p>{g.error_message}</p>
                </>
              ) : g.status === 'cancelled' ? (
                <h3>The job was cancelled</h3>
              ) : (
                <>
                  <span className="spinner" aria-hidden />
                  <h3>{g.status === 'queued' ? 'Waiting for your PC' : 'Generating on your PC'}</h3>
                  {g.status === 'queued' && device && !device.online ? (
                    <p>{device.name} is offline. The job starts when it connects, or fails after 10 minutes.</p>
                  ) : null}
                  {g.device === null ? <p>The device for this job was removed.</p> : null}
                </>
              )}
            </div>
          )}
        </div>

        <aside className="card stack">
          <div className="row">
            <ProviderBadge provider={g.provider} />
            <StatusBadge status={g.status} />
          </div>
          <div>
            <h3>Prompt</h3>
            <p className="prompt-text">{g.prompt}</p>
          </div>
          {g.reply_text ? (
            <div>
              <h3>Reply from {providerLabel(g.provider)}</h3>
              <p className="small" style={{ margin: 0 }}>
                {g.reply_text}
              </p>
            </div>
          ) : null}
          <dl className="facts small">
            <dt>Device</dt>
            <dd>{g.device === null ? 'Removed device' : (device?.name ?? `#${g.device}`)}</dd>
            <dt>Source</dt>
            <dd>{g.source === 'web' ? 'Sent from the web' : 'Claude on the PC'}</dd>
            {g.aspect_ratio ? (
              <>
                <dt>Aspect ratio</dt>
                <dd>{g.aspect_ratio}</dd>
              </>
            ) : null}
            <dt>Created</dt>
            <dd>{formatDateTime(g.created_at)}</dd>
            {g.finished_at ? (
              <>
                <dt>Finished</dt>
                <dd>{formatDateTime(g.finished_at)}</dd>
                <dt>Took</dt>
                <dd>{durationBetween(g.started_at ?? g.created_at, g.finished_at)}</dd>
              </>
            ) : null}
            {g.error_code ? (
              <>
                <dt>Error</dt>
                <dd className="mono">{g.error_code}</dd>
              </>
            ) : null}
          </dl>
        </aside>
      </div>

      <Dialog open={confirmDelete} title="Delete this job?" onClose={() => setConfirmDelete(false)}>
        <div className="stack">
          <p style={{ margin: 0 }}>The job and its images are deleted from the dashboard. Copies saved on your PC are kept.</p>
          <div className="dialog-actions">
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              busy={busy}
              onClick={() =>
                act(async () => {
                  await api.generations.remove(g.id);
                  router.replace('/gallery');
                })
              }
            >
              Delete
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
