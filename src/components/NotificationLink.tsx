'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type MouseEvent, type ReactNode } from 'react';

export default function NotificationLink({ id, href, children, onRead }: {
  id: string; href: string; children: ReactNode; onRead?: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);

  async function open(event: MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      const response = await fetch('/api/admin/attention', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) throw new Error('Could not mark notification as read');
      window.dispatchEvent(new Event('arat:notifications-changed'));
      onRead?.();
      router.push(href);
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  return <>
    <Link href={href} onClick={open} aria-busy={pending}>{children}</Link>
    {error && <small role="alert">Could not open the notification. Try again.</small>}
  </>;
}
