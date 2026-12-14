'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { approveAndSendSelectedRfqsAction } from '@/app/actions';
import { T, useI18n } from '@/components/language';
import { RfqDraftDetails, type Rfq } from './draft-details';

export function InquiryRfqs({ inquiryId, items }: { inquiryId: string; items: Rfq[] }) {
  const router = useRouter();
  const { t } = useI18n();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const eligible = items.filter((item) => ['pending_approval', 'approved'].includes(item.status));
  const ordered = [...eligible, ...items.filter((item) => !eligible.includes(item))];
  const selectedIds = eligible.filter((item) => selected.includes(item.id)).map((item) => item.id);

  async function sendSelected() {
    if (!window.confirm(t('Approve and send the selected RFQs now?'))) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await approveAndSendSelectedRfqsAction({ inquiryId, rfqIds: selectedIds });
      setSelected(result.failed);
      setFailed(result.failed.length > 0);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      router.refresh();
    }
  }

  return <section className="detail-card" id="inquiry-rfqs" style={{ display: 'grid', gap: '12px' }}>
    <h2><T>Supplier RFQs</T></h2>
    {eligible.length > 0 && <div className="topbar-actions">
      <button type="button" className="secondary-button" disabled={busy}
        onClick={() => setSelected(selectedIds.length === eligible.length ? [] : eligible.map((item) => item.id))}>
        <T>{selectedIds.length === eligible.length ? 'Clear selection' : 'Select all unsent RFQs'}</T>
      </button>
      <button type="button" className="primary-button" disabled={busy || !selectedIds.length || selectedIds.length > 30} onClick={sendSelected}>
        <T>{busy ? 'Sending…' : 'Approve and send selected'}</T>{selectedIds.length > 0 ? ' (' + selectedIds.length + ')' : ''}
      </button>
    </div>}
    {failed && <p role="alert"><T>Some RFQs could not be sent. Review their status before retrying.</T></p>}
    {ordered.length ? ordered.map((item) => <article key={item.id} style={{ display: 'grid', gap: '8px' }}>
      {eligible.some((entry) => entry.id === item.id) && <label className="topbar-actions">
        <input type="checkbox" checked={selected.includes(item.id)} disabled={busy}
          onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id))} />
        <T>Select for sending</T> · {item.suppliers?.legal_name ?? item.recipient_email}
      </label>}
      <RfqDraftDetails item={item} showInquiryLink={false} />
    </article>) : <p className="muted"><T>No RFQs found.</T></p>}
  </section>;
}
