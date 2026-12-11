'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { setSupplierVerificationAction } from '@/app/actions';
import { T } from '@/components/language';
import { oneRelated } from '@/lib/data/relations';

type Supplier = { verification_status: string; identity_needs_review: boolean | null };
export type Candidate = {
  id: string; supplier_id: string | null; proposed_name: string; proposed_website: string | null; status: string;
  suppliers: Supplier | Supplier[] | null;
};

function websiteHref(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

function title(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

export function SupplierCandidates({ inquiryId, candidates }: { inquiryId: string; candidates: Candidate[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (!candidates.length) return null;

  async function verify(candidateId: string, verified: boolean) {
    setBusy(candidateId);
    setFailed(false);
    try {
      const result = await setSupplierVerificationAction({ inquiryId, candidateId, verified });
      if (result.ok) router.refresh();
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  }

  return <section className="detail-card">
    <h2><T>Supplier candidates</T></h2>
    {failed && <p role="alert"><T>Could not update supplier verification.</T></p>}
    <div className="list">{candidates.map((item) => {
      const supplier = oneRelated(item.suppliers);
      const url = websiteHref(item.proposed_website);
      const verified = supplier?.verification_status === 'verified';
      return <div className="list-item" key={item.id}>
        <div>
          <strong>{url ? <a href={url} target="_blank" rel="noreferrer">{item.proposed_name} ↗</a> : item.proposed_name}</strong>
          <div className="muted"><T>{title(item.status)}</T> · <T>{title(supplier?.verification_status ?? 'unverified')}</T></div>
        </div>
        {item.supplier_id && supplier && !supplier.identity_needs_review && <button type="button" className="secondary-button"
          disabled={busy !== null} onClick={() => verify(item.id, !verified)}>
          <T>{busy === item.id ? 'Saving…' : verified ? 'Mark unverified' : 'Mark verified'}</T>
        </button>}
      </div>;
    })}</div>
  </section>;
}
