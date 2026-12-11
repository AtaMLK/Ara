'use client';

import { T } from '@/components/language';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';

type Submission = { inquiryId: string } | { error: string; signIn?: boolean };

export default function InquiryForm({
  children,
  submitAction,
}: {
  children: ReactNode;
  submitAction: (data: FormData) => Promise<Submission>;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ error: string; signIn?: boolean }>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    const data = new FormData(event.currentTarget);
    setPending(true);
    setFailure(undefined);
    try {
      const result = await submitAction(data);
      if ('inquiryId' in result) {
        router.push(`/customer/inquiries/${result.inquiryId}`);
        return;
      }
      setFailure(result);
    } catch {
      setFailure({ error: 'Could not confirm submission. Check My Requests before trying again.' });
    }
    setPending(false);
  }

  return (
    <form onSubmit={submit}>
      {children}
      {failure && (
        <div className="error-box" role="alert">
          {failure.error}
          {failure.signIn && <> <Link href="/login" target="_blank" rel="noopener noreferrer">Sign in in a new tab</Link>, then retry here.</>}
        </div>
      )}
      <div className="form-actions inquiry-submit-row">
        <Link className="secondary-button" href="/customer"><T>Cancel</T></Link>
        <button className="primary-button" type="submit" disabled={pending}>{pending ? 'Submitting…' : 'Submit request'}</button>
      </div>
    </form>
  );
}
