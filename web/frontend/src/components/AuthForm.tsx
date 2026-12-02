'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, messageOf } from '@/lib/api';
import { safeNext, useAuth } from '@/lib/auth';
import { MockBanner } from './AppShell';
import { Alert, Button, Field } from './ui';

export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const { status, login, register } = useAuth();
  const router = useRouter();
  const next = safeNext(useSearchParams().get('next'));
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (status === 'signed-in') router.replace(next);
  }, [status, next, router]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'login') await login(username, password);
      else await register(username, email, password);
      router.replace(next);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (name: string) => (error instanceof ApiError ? error.field(name) : undefined);
  const generalError = error instanceof ApiError && Object.keys(error.fieldErrors).some((k) => k !== 'non_field_errors') ? null : error;
  const isLogin = mode === 'login';
  const nextQuery = next !== '/gallery' ? `?next=${encodeURIComponent(next)}` : '';

  return (
    <>
      <MockBanner />
      <div className="auth-wrap">
        <div className="card auth-card">
          <h1>{isLogin ? 'Sign in' : 'Create your account'}</h1>
          <p>
            {isLogin
              ? 'See your image history and send prompts to PAB on your PC.'
              : 'Your images are still generated on your own PC, with your own accounts.'}
          </p>
          <form className="stack" onSubmit={onSubmit} noValidate>
            {generalError ? <Alert>{messageOf(generalError)}</Alert> : null}
            <Field label={isLogin ? 'Username or email' : 'Username'} error={fieldError('username')}>
              {(p) => (
                <input {...p} name="username" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
              )}
            </Field>
            {!isLogin ? (
              <Field label="Email" error={fieldError('email')}>
                {(p) => <input {...p} name="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}
              </Field>
            ) : null}
            <Field label="Password" error={fieldError('password')} hint={isLogin ? undefined : 'At least 8 characters, not too common.'}>
              {(p) => (
                <input
                  {...p}
                  name="password"
                  type="password"
                  autoComplete={isLogin ? 'current-password' : 'new-password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" busy={busy}>
              {isLogin ? 'Sign in' : 'Create account'}
            </Button>
          </form>
          <p className="small muted" style={{ marginBottom: 0 }}>
            {isLogin ? (
              <>
                New here? <Link href={`/register${nextQuery}`}>Create an account</Link>
              </>
            ) : (
              <>
                Already have an account? <Link href={`/login${nextQuery}`}>Sign in</Link>
              </>
            )}
          </p>
        </div>
      </div>
    </>
  );
}
