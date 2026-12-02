'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, onUnauthorized, type User } from './api';

type Status = 'loading' | 'signed-out' | 'signed-in';

interface AuthContextValue {
  status: Status;
  user: User | null;
  login(username: string, password: string): Promise<void>;
  register(username: string, email: string, password: string): Promise<void>;
  logout(): Promise<void>;
  setUser(user: User): void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [user, setUserState] = useState<User | null>(null);

  const signOutLocally = useCallback(() => {
    api.tokens.set(null);
    setUserState(null);
    setStatus('signed-out');
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!api.tokens.get()) {
      setStatus('signed-out');
      return;
    }
    api.auth
      .me()
      .then((me) => {
        if (cancelled) return;
        setUserState(me);
        setStatus('signed-in');
      })
      .catch(() => {
        if (!cancelled) signOutLocally();
      });
    return () => {
      cancelled = true;
    };
  }, [signOutLocally]);

  useEffect(() => onUnauthorized(signOutLocally), [signOutLocally]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      async login(username, password) {
        const answer = await api.auth.login({ username, password });
        setUserState(answer.user);
        setStatus('signed-in');
      },
      async register(username, email, password) {
        const answer = await api.auth.register({ username, email, password });
        setUserState(answer.user);
        setStatus('signed-in');
      },
      async logout() {
        try {
          await api.auth.logout();
        } catch {
          // the token is dropped locally either way
        }
        signOutLocally();
      },
      setUser: setUserState,
    }),
    [status, user, signOutLocally],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}

/** Only allows same-site paths after sign-in, so ?next= can't send the user elsewhere. */
export function safeNext(next: string | null | undefined, fallback = '/gallery'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return fallback;
  return next;
}
