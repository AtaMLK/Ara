'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { approveAndSendSelectedRfqsAction, sendRfqAction } from '@/app/actions';
import { T, useI18n } from '@/components/language';

export function SendRfqButton({ id, inquiryId, approved }: { id: string; inquiryId: string; approved: boolean }) {
  const router = useRouter();
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function send() {
    if (!window.confirm(t('Send this RFQ to the supplier now?'))) return;
    setLoading(true);
    setFailed(false);
    try {
      if (approved) await sendRfqAction(id);
      else {
        const result = await approveAndSendSelectedRfqsAction({ inquiryId, rfqIds: [id] });
        setFailed(result.failed.length > 0);
      }
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
      router.refresh();
    }
  }

  return <>
    <button type="button" className="primary-button" onClick={send} disabled={loading}>
      <T>{loading ? 'Sending…' : approved ? 'Send email' : 'Approve and send'}</T>
    </button>
    {failed && <span role="alert"><T>Could not send the RFQ. Check its status before retrying.</T></span>}
  </>;
}
