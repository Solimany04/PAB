'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Alert, Button, Dialog, Empty, Field, Loading, ProviderBadge } from '@/components/ui';
import { ApiError, PROVIDERS, api, messageOf, type PromptInput, type PromptTemplate, type ProviderId } from '@/lib/api';
import { parseTags, providerLabel, timeAgo } from '@/lib/format';

const EMPTY: PromptInput = { title: '', text: '', provider: '', tags: [] };

export default function PromptsPage() {
  const [prompts, setPrompts] = useState<PromptTemplate[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [editing, setEditing] = useState<PromptTemplate | 'new' | null>(null);
  const [deleting, setDeleting] = useState<PromptTemplate | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [tagsText, setTagsText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const refresh = useCallback(async () => {
    try {
      setPrompts(await api.prompts.list());
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const allTags = useMemo(() => [...new Set(prompts?.flatMap((p) => p.tags) ?? [])].sort(), [prompts]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (prompts ?? []).filter(
      (p) => (!tag || p.tags.includes(tag)) && (!q || p.title.toLowerCase().includes(q) || p.text.toLowerCase().includes(q)),
    );
  }, [prompts, query, tag]);

  function openEditor(target: PromptTemplate | 'new') {
    const source = target === 'new' ? EMPTY : target;
    setForm({ title: source.title, text: source.text, provider: source.provider, tags: source.tags });
    setTagsText(source.tags.join(', '));
    setError(null);
    setEditing(target);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const input = { ...form, tags: parseTags(tagsText) };
      if (editing === 'new') await api.prompts.create(input);
      else if (editing) await api.prompts.update(editing.id, input);
      setEditing(null);
      await refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.prompts.remove(deleting.id);
      setDeleting(null);
      await refresh();
    } catch (err) {
      setLoadError(err);
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (name: string) => (error instanceof ApiError ? error.field(name) : undefined);
  const generalError = error && !['title', 'text', 'provider', 'tags'].some((k) => fieldError(k)) ? error : null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Prompt library</h1>
          <p>Save prompts you reuse, then send them to your PC in one click.</p>
        </div>
        <Button onClick={() => openEditor('new')}>New prompt</Button>
      </div>

      {prompts?.length ? (
        <div className="filters" style={{ gridTemplateColumns: '2fr 1fr' }} role="search">
          <input type="search" placeholder="Search titles and text" aria-label="Search prompts" value={query} onChange={(e) => setQuery(e.target.value)} />
          <select aria-label="Tag" value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">All tags</option>
            {allTags.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {loadError ? <Alert>{messageOf(loadError)}</Alert> : null}
      {!prompts && !loadError ? <Loading label="Loading prompts" /> : null}
      {prompts && !prompts.length ? (
        <Empty title="No saved prompts">
          <p>Keep a style, a product description or a scene you use often.</p>
          <Button onClick={() => openEditor('new')}>New prompt</Button>
        </Empty>
      ) : null}
      {prompts?.length && !visible.length ? <Empty title="No prompts match" /> : null}

      <div className="prompt-list">
        {visible.map((p) => (
          <article key={p.id} className="card prompt-card">
            <div className="card-head" style={{ marginBottom: 0 }}>
              <h2>{p.title}</h2>
              <ProviderBadge provider={p.provider} />
            </div>
            <p>{p.text}</p>
            {p.tags.length ? (
              <div className="tags" style={{ marginBottom: 12 }}>
                {p.tags.map((t) => (
                  <span key={t} className="tag">
                    {t}
                  </span>
                ))}
              </div>
            ) : null}
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="small muted">Edited {timeAgo(p.updated_at)}</span>
              <div className="row">
                <Button variant="ghost" onClick={() => setDeleting(p)}>
                  Delete
                </Button>
                <Button variant="secondary" onClick={() => openEditor(p)}>
                  Edit
                </Button>
                <Link className="btn btn-primary" href={`/submit?template=${p.id}`}>
                  Use
                </Link>
              </div>
            </div>
          </article>
        ))}
      </div>

      <Dialog open={editing !== null} title={editing === 'new' ? 'New prompt' : 'Edit prompt'} onClose={() => setEditing(null)}>
        <form className="stack" onSubmit={save}>
          {generalError ? <Alert>{messageOf(generalError)}</Alert> : null}
          <Field label="Title" error={fieldError('title')}>
            {(p) => <input {...p} required maxLength={200} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />}
          </Field>
          <Field label="Prompt" error={fieldError('text')}>
            {(p) => <textarea {...p} required rows={6} value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />}
          </Field>
          <div className="grid-2">
            <Field label="Provider" error={fieldError('provider')}>
              {(p) => (
                <select {...p} value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value as ProviderId | '' })}>
                  <option value="">Any provider</option>
                  {PROVIDERS.map((id) => (
                    <option key={id} value={id}>
                      {providerLabel(id)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Tags" error={fieldError('tags')} hint="Comma separated">
              {(p) => <input {...p} value={tagsText} placeholder="product, studio" onChange={(e) => setTagsText(e.target.value)} />}
            </Field>
          </div>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="submit" busy={busy}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={deleting !== null} title="Delete prompt?" onClose={() => setDeleting(null)}>
        <div className="stack">
          <p style={{ margin: 0 }}>
            <strong>{deleting?.title}</strong> is removed from your library. Images made with it stay in the gallery.
          </p>
          <div className="dialog-actions">
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" busy={busy} onClick={remove}>
              Delete
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
