'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { Loading } from './ui';

const NAV = [
  { href: '/gallery', label: 'Gallery' },
  { href: '/submit', label: 'New image' },
  { href: '/prompts', label: 'Prompts' },
  { href: '/devices', label: 'Devices' },
];

export function MockBanner() {
  if (api.mode === 'none') return null;
  return (
    <div className="mock-banner" role="note">
      {api.mode === 'all'
        ? 'Demo mode: everything runs on sample data in this browser.'
        : 'History and prompts use sample data until the backend ships them.'}
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { status, user, logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (status === 'signed-out') router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [status, pathname, router]);

  if (status !== 'signed-in' || !user) return <Loading label="Checking your session" />;

  return (
    <>
      <header className="topbar">
        <Link href="/gallery" className="brand">
          PAB <span>Dashboard</span>
        </Link>
        <nav aria-label="Main">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} aria-current={pathname.startsWith(item.href) ? 'page' : undefined}>
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="account">
          <Link href="/account" aria-current={pathname.startsWith('/account') ? 'page' : undefined}>
            {user.display_name || user.username}
          </Link>
          <button type="button" className="link-btn" onClick={() => logout()}>
            Sign out
          </button>
        </div>
      </header>
      <MockBanner />
      <main className="page">{children}</main>
    </>
  );
}
