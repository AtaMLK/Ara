'use client';

import { useState } from 'react';
import { getSupplierReplyAttachmentAction } from '@/app/actions';
import { T } from '@/components/language';

export function SupplierReplyAttachment({ inquiryId, responseId, index, fileName }: {
  inquiryId: string; responseId: string; index: number; fileName: string;
}) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    setFailed(false);
    try {
      const result = await getSupplierReplyAttachmentAction({ inquiryId, responseId, index });
      window.location.assign(result.url);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="secondary-button" disabled={busy} onClick={download}>{fileName} ↓</button>
    {failed && <span role="alert"><T>Could not download the attachment.</T></span>}
  </>;
}
