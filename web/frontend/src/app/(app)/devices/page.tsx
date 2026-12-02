'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Alert, Button, CopyButton, Dialog, Empty, Field, Loading, OnlineDot, ProviderStateBadge } from '@/components/ui';
import { API_URL, ApiError, api, messageOf, type Device, type DeviceWithToken } from '@/lib/api';
import { formatDateTime, timeAgo } from '@/lib/format';
import { useDashboardEvents } from '@/lib/events';
import { usePoll } from '@/lib/usePoll';

/** The dashboard origin the PAB server should dial, derived from the API URL. */
function dashboardUrl(): string {
  try {
    return new URL(API_URL).origin;
  } catch {
    return API_URL;
  }
}

function TokenReveal({ result, rotated }: { result: DeviceWithToken; rotated: boolean }) {
  return (
    <div className="stack">
      <Alert kind="warning">
        Copy this token now. It is shown only once{rotated ? ', and the old token has stopped working' : ''}.
      </Alert>
      <div className="token-box">
        <code data-testid="device-token">{result.token}</code>
        <CopyButton text={result.token} />
      </div>
      <div>
        <h3>Link PAB on {result.device.name}</h3>
        <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            Open PAB settings (the extension popup, then <strong>Settings</strong>).
          </li>
          <li>
            In <strong>Cloud</strong>, turn it on, set the dashboard URL to <code>{dashboardUrl()}</code> and paste the token.
          </li>
          <li>
            Or set the environment variables <code>PAB_CLOUD_URL</code> and <code>PAB_CLOUD_TOKEN</code> and restart Claude Desktop.
          </li>
        </ol>
        <p className="small muted">PAB without these settings keeps working on its own, as before.</p>
      </div>
    </div>
  );
}

function DeviceCard({
  device,
  onRename,
  onRotate,
  onDelete,
}: {
  device: Device;
  onRename: (d: Device) => void;
  onRotate: (d: Device) => void;
  onDelete: (d: Device) => void;
}) {
  return (
    <article className="card" aria-label={device.name}>
      <div className="card-head">
        <div className="row">
          <OnlineDot online={device.online} />
          <h2>{device.name}</h2>
          <span className="muted small">{device.online ? 'Online' : 'Offline'}</span>
        </div>
        <div className="row">
          <Button variant="ghost" onClick={() => onRename(device)}>
            Rename
          </Button>
          <Button variant="secondary" onClick={() => onRotate(device)}>
            New token
          </Button>
          <Button variant="danger" onClick={() => onDelete(device)}>
            Remove
          </Button>
        </div>
      </div>
      <div className="device-meta">
        <span>
          Token <code>{device.token_prefix}...</code>
        </span>
        <span>Last seen {timeAgo(device.last_seen_at)}</span>
        {device.client_version ? <span>PAB {device.client_version}</span> : null}
        <span title={formatDateTime(device.created_at)}>Added {timeAgo(device.created_at)}</span>
      </div>
      {device.providers.length ? (
        <div className="row">
          {device.providers.map((p) => (
            <ProviderStateBadge key={p.provider} provider={p.provider} state={p.state} detail={p.detail} />
          ))}
        </div>
      ) : (
        <p className="small muted" style={{ margin: 0 }}>
          {device.last_seen_at ? 'No provider status reported yet.' : 'Not linked yet. Add the token to PAB on this PC.'}
        </p>
      )}
    </article>
  );
}

type Modal =
  | { kind: 'create' }
  | { kind: 'rename'; device: Device }
  | { kind: 'rotate'; device: Device }
  | { kind: 'delete'; device: Device }
  | { kind: 'token'; result: DeviceWithToken; rotated: boolean }
  | null;

export default function DevicesPage() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  const refresh = useCallback(async () => {
    try {
      setDevices(await api.devices.list());
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  usePoll(refresh, 15000, devices !== null);
  useDashboardEvents(
    useCallback((event) => {
      if (event.type !== 'device.updated') return;
      setDevices((list) => list && list.map((d) => (d.id === event.device.id ? event.device : d)));
    }, []),
  );

  const open = (next: Modal) => {
    setActionError(null);
    setName(next && 'device' in next ? next.device.name : '');
    setModal(next);
  };
  const close = () => setModal(null);

  async function run(action: () => Promise<Modal>) {
    setBusy(true);
    setActionError(null);
    try {
      const next = await action();
      await refresh();
      setModal(next);
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

  const nameError = actionError instanceof ApiError ? actionError.field('name') : undefined;
  const otherError = actionError && !nameError ? <Alert>{messageOf(actionError)}</Alert> : null;

  const submitName = (event: FormEvent) => {
    event.preventDefault();
    if (modal?.kind === 'create') {
      void run(async () => ({ kind: 'token', result: await api.devices.create(name), rotated: false }));
    } else if (modal?.kind === 'rename') {
      const id = modal.device.id;
      void run(async () => (await api.devices.rename(id, name), null));
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Devices</h1>
          <p>Each PC that runs PAB links to the dashboard with its own token.</p>
        </div>
        <Button onClick={() => open({ kind: 'create' })}>Add device</Button>
      </div>

      {loadError ? <Alert>{messageOf(loadError)}</Alert> : null}
      {devices === null && !loadError ? <Loading label="Loading devices" /> : null}
      {devices && !devices.length ? (
        <Empty title="No devices yet">
          <p>Add the PC that runs PAB to send it prompts from here and see its images.</p>
          <Button onClick={() => open({ kind: 'create' })}>Add device</Button>
        </Empty>
      ) : null}
      {devices?.length ? (
        <div className="device-list">
          {devices.map((d) => (
            <DeviceCard
              key={d.id}
              device={d}
              onRename={(device) => open({ kind: 'rename', device })}
              onRotate={(device) => open({ kind: 'rotate', device })}
              onDelete={(device) => open({ kind: 'delete', device })}
            />
          ))}
        </div>
      ) : null}

      <Dialog open={modal?.kind === 'create' || modal?.kind === 'rename'} title={modal?.kind === 'rename' ? 'Rename device' : 'Add device'} onClose={close}>
        <form className="stack" onSubmit={submitName}>
          {otherError}
          <Field label="Name" error={nameError} hint="For example: Home PC, Work laptop.">
            {(p) => <input {...p} autoFocus required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" busy={busy}>
              {modal?.kind === 'rename' ? 'Save' : 'Create and show token'}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={modal?.kind === 'rotate'} title="Make a new token?" onClose={close}>
        {modal?.kind === 'rotate' ? (
          <div className="stack">
            {otherError}
            <p style={{ margin: 0 }}>
              The current token for <strong>{modal.device.name}</strong> stops working at once. PAB on that PC disconnects until you paste the new one.
            </p>
            <div className="dialog-actions">
              <Button variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button
                busy={busy}
                onClick={() => {
                  const id = modal.device.id;
                  void run(async () => ({ kind: 'token', result: await api.devices.rotateToken(id), rotated: true }));
                }}
              >
                Make new token
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog open={modal?.kind === 'delete'} title="Remove device?" onClose={close}>
        {modal?.kind === 'delete' ? (
          <div className="stack">
            {otherError}
            <p style={{ margin: 0 }}>
              <strong>{modal.device.name}</strong> is unlinked and its token stops working. PAB on that PC keeps working locally.
            </p>
            <div className="dialog-actions">
              <Button variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button
                variant="danger"
                busy={busy}
                onClick={() => {
                  const id = modal.device.id;
                  void run(async () => (await api.devices.remove(id), null));
                }}
              >
                Remove
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog open={modal?.kind === 'token'} title="Device token" onClose={close}>
        {modal?.kind === 'token' ? (
          <div className="stack">
            <TokenReveal result={modal.result} rotated={modal.rotated} />
            <div className="dialog-actions">
              <Button onClick={close}>I copied it</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
