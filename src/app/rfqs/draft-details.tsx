'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { DateText, T } from '@/components/language';
import { updateRfqDraftAction } from '@/app/actions';
import { supplierCountry } from '@/lib/suppliers/sourcing';
import { SendRfqButton } from './approve-button';

export type Rfq = {
  id: string; inquiry_id: string; subject: string; body: string; status: string;
  recipient_email: string | null; created_at: string;
  suppliers: { legal_name: string; primary_country: string | null } | null;
  inquiries: { reference: string } | null;
};

export function RfqDraftDetails({ item, showInquiryLink = true }: { item: Rfq; showInquiryLink?: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const editable = ['draft', 'pending_approval'].includes(item.status);
  const country = supplierCountry(item.suppliers?.primary_country);
  const statusLabel = item.status.replaceAll('_', ' ').replace(/\b\w/g, (char) => char.toUpperCase());

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(false);
    try {
      const result = await updateRfqDraftAction({
        id: item.id, subject: String(form.get('subject')), body: String(form.get('body')),
        originalSubject: item.subject, originalBody: item.body,
      });
      if (!result.ok) { setError(true); return; }
      setEditing(false);
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <details className="detail-card" id={'rfq-' + item.id}>
    <summary><strong>{item.suppliers?.legal_name ?? item.recipient_email ?? 'RFQ'}</strong>{country && <> · {country}</>} · <T>{statusLabel}</T> · <DateText value={item.created_at} /></summary>
    {showInquiryLink && <p><Link href={'/inquiries/' + item.inquiry_id + '#inquiry-rfqs'}>{item.inquiries?.reference ?? <T>Open request</T>}</Link></p>}
    <p><strong><T>Recipient</T></strong> {item.recipient_email ?? '—'}</p>
    {editing && editable ? <form onSubmit={save} style={{ display: 'grid', gap: '12px' }}>
      <label style={{ display: 'grid', gap: '6px' }}><T>Subject</T><input name="subject" required maxLength={240} defaultValue={item.subject} /></label>
      <label style={{ display: 'grid', gap: '6px' }}><T>Email body</T><textarea name="body" required maxLength={30000} rows={12} defaultValue={item.body} /></label>
      {error && <p role="alert"><T>Could not save the draft. Reload the page and try again.</T></p>}
      <div className="topbar-actions"><button className="button" disabled={busy}><T>{busy ? 'Saving…' : 'Save draft'}</T></button><button type="button" className="secondary-button" disabled={busy} onClick={() => setEditing(false)}><T>Cancel</T></button></div>
    </form> : <>
      <p><strong><T>Subject</T></strong> {item.subject}</p>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.body}</p>
      <div className="topbar-actions">
        {editable && <button type="button" className="secondary-button" onClick={() => { setError(false); setEditing(true); }}><T>Edit draft</T></button>}
        {['pending_approval', 'approved'].includes(item.status) && <SendRfqButton id={item.id} inquiryId={item.inquiry_id} approved={item.status === 'approved'} />}
      </div>
    </>}
  </details>;
}
