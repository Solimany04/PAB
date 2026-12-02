'use client';

import { useState, type FormEvent } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { ApiError, api, messageOf } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { useAuth } from '@/lib/auth';

function useForm() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await action();
      setDone(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const field = (name: string) => (error instanceof ApiError ? error.field(name) : undefined);
  return { busy, error, done, run, field };
}

export default function AccountPage() {
  const { user, setUser } = useAuth();
  const [displayName, setDisplayName] = useState(user?.display_name ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const profile = useForm();
  const password = useForm();

  if (!user) return null;

  const saveProfile = (e: FormEvent) => {
    e.preventDefault();
    void profile.run(async () => setUser(await api.auth.updateMe({ display_name: displayName, email })));
  };
  const savePassword = (e: FormEvent) => {
    e.preventDefault();
    void password.run(async () => {
      await api.auth.changePassword({ current_password: current, new_password: next });
      setCurrent('');
      setNext('');
    });
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Account</h1>
          <p>
            Signed in as <strong>{user.username}</strong>, member since {formatDateTime(user.date_joined)}.
          </p>
        </div>
      </div>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <form className="card stack" onSubmit={saveProfile}>
          <h2>Profile</h2>
          {profile.done ? <Alert kind="success">Saved.</Alert> : null}
          {profile.error && !profile.field('email') && !profile.field('display_name') ? <Alert>{messageOf(profile.error)}</Alert> : null}
          <Field label="Display name" error={profile.field('display_name')}>
            {(p) => <input {...p} value={displayName} maxLength={100} onChange={(e) => setDisplayName(e.target.value)} />}
          </Field>
          <Field label="Email" error={profile.field('email')}>
            {(p) => <input {...p} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
          <Button type="submit" busy={profile.busy}>
            Save profile
          </Button>
        </form>
        <form className="card stack" onSubmit={savePassword}>
          <h2>Password</h2>
          {password.done ? <Alert kind="success">Password changed. Other sessions were signed out.</Alert> : null}
          {password.error && !password.field('current_password') && !password.field('new_password') ? (
            <Alert>{messageOf(password.error)}</Alert>
          ) : null}
          <Field label="Current password" error={password.field('current_password')}>
            {(p) => <input {...p} type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />}
          </Field>
          <Field label="New password" error={password.field('new_password')}>
            {(p) => <input {...p} type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} />}
          </Field>
          <Button type="submit" busy={password.busy}>
            Change password
          </Button>
        </form>
      </div>
    </>
  );
}
