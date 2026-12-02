'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Alert, Button, Field, Loading } from '@/components/ui';
import {
  ASPECT_RATIOS,
  ApiError,
  PROVIDERS,
  api,
  messageOf,
  type Device,
  type PromptTemplate,
  type ProviderId,
} from '@/lib/api';
import { PROVIDER_STATE_LABELS, providerLabel } from '@/lib/format';

function SubmitForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [provider, setProvider] = useState<ProviderId>('gemini');
  const [ratio, setRatio] = useState('');
  const [prompt, setPrompt] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [list, prompts] = await Promise.all([api.devices.list(), api.prompts.list().catch(() => [])]);
        if (cancelled) return;
        setDevices(list);
        setTemplates(prompts);
        const preferred = list.find((d) => d.online) ?? list[0];
        if (preferred) setDeviceId(String(preferred.id));

        // Prefill from ?template=<prompt id> or ?from=<generation id>.
        const template = prompts.find((p) => String(p.id) === params.get('template'));
        if (template) {
          setTemplateId(String(template.id));
          setPrompt(template.text);
          if (template.provider) setProvider(template.provider);
        } else if (params.get('from')) {
          const source = await api.generations.get(Number(params.get('from')));
          if (cancelled) return;
          setPrompt(source.prompt);
          setProvider(source.provider);
          setRatio(source.aspect_ratio);
          if (list.some((d) => d.id === source.device)) setDeviceId(String(source.device));
        }
      } catch (err) {
        if (!cancelled) setError(err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params]);

  const device = devices?.find((d) => String(d.id) === deviceId);
  const providerState = useMemo(() => device?.providers.find((p) => p.provider === provider), [device, provider]);

  function applyTemplate(id: string) {
    setTemplateId(id);
    const template = templates.find((p) => String(p.id) === id);
    if (!template) return;
    setPrompt(template.text);
    if (template.provider) setProvider(template.provider);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await api.generations.create({
        device: Number(deviceId),
        provider,
        prompt,
        ...(ratio ? { aspect_ratio: ratio } : {}),
        ...(templateId ? { prompt_template: Number(templateId) } : {}),
      });
      router.push(`/gallery/${created.id}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  if (!devices) return error ? <Alert>{messageOf(error)}</Alert> : <Loading />;

  if (!devices.length) {
    return (
      <div className="card empty">
        <h3>Add a device first</h3>
        <p>Prompts are sent to PAB on your own PC, so the dashboard needs to know which PC.</p>
        <Link className="btn btn-primary" href="/devices">
          Add device
        </Link>
      </div>
    );
  }

  const fieldError = (name: string) => (error instanceof ApiError ? error.field(name) : undefined);
  const hasFieldErrors = error instanceof ApiError && ['device', 'provider', 'prompt', 'aspect_ratio'].some((k) => error.field(k));

  return (
    <form className="card stack" onSubmit={onSubmit} style={{ maxWidth: 760 }}>
      {error && !hasFieldErrors ? <Alert>{messageOf(error)}</Alert> : null}

      <div className="grid-2">
        <Field label="Device" error={fieldError('device')}>
          {(p) => (
            <select {...p} value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.online ? 'online' : 'offline'})
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Provider" error={fieldError('provider')}>
          {(p) => (
            <select {...p} value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)}>
              {PROVIDERS.map((id) => {
                const state = device?.providers.find((s) => s.provider === id)?.state;
                return (
                  <option key={id} value={id}>
                    {providerLabel(id)}
                    {state && state !== 'ready' ? ` (${PROVIDER_STATE_LABELS[state]?.toLowerCase() ?? state})` : ''}
                  </option>
                );
              })}
            </select>
          )}
        </Field>
      </div>

      {device && !device.online ? (
        <Alert kind="warning">
          {device.name} is offline. The job waits until it connects, and fails after 10 minutes.
        </Alert>
      ) : null}
      {device?.online && providerState && providerState.state !== 'ready' && providerState.state !== 'busy' ? (
        <Alert kind="warning">
          {providerLabel(provider)} on {device.name}: {providerState.detail || PROVIDER_STATE_LABELS[providerState.state]}.
        </Alert>
      ) : null}

      {templates.length ? (
        <Field label="Start from a saved prompt" hint={<Link href="/prompts">Manage prompt library</Link>}>
          {(p) => (
            <select {...p} value={templateId} onChange={(e) => applyTemplate(e.target.value)}>
              <option value="">None</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}

      <Field label="Prompt" error={fieldError('prompt')}>
        {(p) => (
          <textarea
            {...p}
            required
            rows={6}
            placeholder="A 4:5 product shot of a wool blanket on a linen sofa, soft morning light"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        )}
      </Field>

      <Field label="Aspect ratio" error={fieldError('aspect_ratio')} hint="Added to the prompt. The site decides the final size.">
        {(p) => (
          <select {...p} value={ratio} onChange={(e) => setRatio(e.target.value)} style={{ maxWidth: 220 }}>
            <option value="">Site default</option>
            {ASPECT_RATIOS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        )}
      </Field>

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button type="submit" busy={busy} disabled={!prompt.trim() || !deviceId}>
          Send to {device?.name ?? 'PC'}
        </Button>
      </div>
    </form>
  );
}

export default function SubmitPage() {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>New image</h1>
          <p>PAB on your PC runs the prompt in your own signed-in browser tab and sends the image back here.</p>
        </div>
      </div>
      <Suspense fallback={<Loading />}>
        <SubmitForm />
      </Suspense>
    </>
  );
}
