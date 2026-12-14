'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { prepareSupplierRfqsAction, removeInquirySupplierAction, setSupplierVerificationAction } from '@/app/actions';
import { T, useI18n } from '@/components/language';
import { oneRelated } from '@/lib/data/relations';
import { supplierCandidateMatchesInquiry } from '@/lib/suppliers/product-evidence';
import { aryaWebsite, isAryaWebsite, sourcingItemForCandidate, supplierCountry, supplierRegion, type SourcingItem } from '@/lib/suppliers/sourcing';

type Supplier = { primary_country: string | null; verification_status: string; identity_needs_review: boolean | null };
type Requirement = { value: string };
type Candidate = {
  id: string; supplier_id: string | null; requirement_id: string | null; proposed_name: string;
  proposed_country: string | null; proposed_website: string | null; status: string;
  match_evidence: { arya_represented_brand?: string; part_number?: string } | null;
  verification_evidence: { source_url?: string; source_name?: string } | null;
  suppliers: Supplier | Supplier[] | null;
  requirements: Requirement | Requirement[] | null;
};

type DraftLink = { id: string; supplierId: string; website?: string | null };

const issueLabels = {
  product: 'Confirm the product for this supplier.',
  identity: 'Review the supplier identity.',
  email: 'A primary supplier email is needed.',
  draft: 'Could not prepare the RFQ draft.',
};

function websiteHref(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function title(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

function RfqLink({ draft }: { draft: DraftLink }) {
  const id = 'rfq-' + draft.id;
  return <Link href={'#' + id} onClick={() => {
    const details = document.getElementById(id);
    if (details instanceof HTMLDetailsElement) details.open = true;
  }}><T>View RFQ</T></Link>;
}

export function SupplierCandidates({ inquiryId, candidates, items, drafts = [] }: {
  inquiryId: string; candidates: Candidate[]; items: SourcingItem[]; drafts?: DraftLink[];
}) {
  const router = useRouter();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [includeArya, setIncludeArya] = useState(false);
  const [prepared, setPrepared] = useState<string[]>([]);
  const [issues, setIssues] = useState<Array<{ name: string; reason: keyof typeof issueLabels }>>([]);

  const currentCandidates = candidates.filter((candidate) => supplierCandidateMatchesInquiry(candidate, items));
  const arya = currentCandidates.filter((item) => isAryaWebsite(item.proposed_website));
  const aryaDraft = drafts.find((draft) => isAryaWebsite(draft.website) || arya.some((item) => item.supplier_id === draft.supplierId));
  const regional = currentCandidates.filter((item) => !isAryaWebsite(item.proposed_website)).map((item) => {
    const supplier = oneRelated(item.suppliers);
    const country = supplierCountry(supplier?.primary_country);
    const requestItem = sourcingItemForCandidate(item.requirement_id, items);
    const draft = drafts.find((entry) => entry.supplierId === item.supplier_id);
    const eligible = Boolean(item.supplier_id && supplier && !supplier.identity_needs_review && requestItem);
    return { item, supplier, country, region: supplierRegion(country), requestItem, draft, eligible };
  });
  const selectable = regional.filter((row) => row.eligible);
  const preferredItemIds = new Set(selectable.filter((row) => row.region === 'turkey' || row.region === 'europe')
    .map((row) => row.requestItem?.requirementId));
  const preferred = selectable.filter((row) => row.region !== 'other' || !preferredItemIds.has(row.requestItem?.requirementId) || row.draft);
  const activeSelection = selected.filter((id) => selectable.some(({ item }) => item.id === id));
  const regions = [
    { key: 'turkey', label: 'Türkiye' },
    { key: 'europe', label: 'Europe' },
    { key: 'other', label: 'Asia and other regions' },
    { key: 'unknown', label: 'Country to confirm' },
  ];

  async function changeCandidate(item: Candidate, verified?: boolean) {
    if (verified === undefined && !window.confirm(t('Remove this supplier from the request and cancel its unsent RFQs?'))) return;
    setBusy(true);
    setError('');
    try {
      const action = { inquiryId, candidateId: item.id };
      const result = verified === undefined
        ? await removeInquirySupplierAction(action)
        : await setSupplierVerificationAction({ ...action, verified });
      if (result.ok) router.refresh();
      else setError('Could not update supplier verification.');
    } catch {
      setError('Could not update the supplier.');
    } finally {
      setBusy(false);
    }
  }

  async function prepare() {
    setBusy(true);
    setError('');
    setPrepared([]);
    setIssues([]);
    try {
      const result = await prepareSupplierRfqsAction({ inquiryId, candidateIds: activeSelection, includeArya });
      setPrepared(result.rfqIds);
      setIssues(result.issues);
      router.refresh();
    } catch {
      setError('Could not prepare RFQs. Check the confirmed products and refresh.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="detail-card" style={{ display: 'grid', gap: '12px' }}>
    <h2><T>Supplier candidates</T></h2>
    <div className="list-item" style={{ flexWrap: 'wrap', gap: '12px' }}>
      <div>
        <strong><a href={aryaWebsite} target="_blank" rel="noreferrer">Arya Automation ↗</a></strong>
        <div className="muted">Türkiye{aryaDraft && <> · <RfqLink draft={aryaDraft} /></>}</div>
        <div className="muted">
          {arya.some((entry) => entry.match_evidence?.arya_represented_brand)
            ? <><T>Assigned to Arya Automation</T> · {[...new Set(arya.map((entry) => entry.match_evidence?.arya_represented_brand).filter(Boolean))].join(', ')}</>
            : <T>Available separately for any product</T>}
        </div>
        {arya.map((item) => {
          const evidence = websiteHref(item.verification_evidence?.source_url);
          const requirement = oneRelated(item.requirements)?.value;
          return requirement && <div key={item.id} className="muted">{evidence ? <a href={evidence} target="_blank" rel="noreferrer">{requirement} ↗</a> : requirement}</div>;
        })}
      </div>
      <div className="topbar-actions">
        <label style={{ display: 'inline-flex', gap: '8px', alignItems: 'center' }}>
          <input type="checkbox" checked={includeArya} disabled={busy} onChange={(event) => setIncludeArya(event.target.checked)} />
          <T>Include Arya in RFQs</T>
        </label>
        {arya[0]?.supplier_id && <button type="button" className="secondary-button" disabled={busy}
          onClick={() => changeCandidate(arya[0], oneRelated(arya[0].suppliers)?.verification_status !== 'verified')}>
          <T>{oneRelated(arya[0].suppliers)?.verification_status === 'verified' ? 'Mark unverified' : 'Mark verified'}</T>
        </button>}
      </div>
    </div>
    {preferred.length > 0 && <div className="topbar-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setSelected(preferred.map(({ item }) => item.id))}><T>{preferred.length === selectable.length ? 'Select all candidates' : 'Select preferred candidates'}</T></button>
      <button type="button" className="secondary-button" disabled={busy || !selected.length && !includeArya}
        onClick={() => { setSelected([]); setIncludeArya(false); }}><T>Clear selection</T></button>
    </div>}
    {regions.map(({ key, label }) => {
      const entries = regional.filter((row) => row.region === key).sort((a, b) =>
        Number(b.supplier?.verification_status === 'verified') - Number(a.supplier?.verification_status === 'verified') ||
        a.item.proposed_name.localeCompare(b.item.proposed_name),
      );
      if (!entries.length) return null;
      const count = new Set(entries.map(({ item }) => item.supplier_id ?? item.proposed_name)).size;
      const open = entries.some((row) => row.draft) || key === 'turkey'
        || (key === 'europe' && new Set(regional.filter((row) => row.region === 'turkey').map((row) => row.item.supplier_id)).size < 5)
        || (key === 'other' && entries.some((row) => preferred.includes(row)));
      return <details key={key} open={open}>
        <summary><strong><T>{label}</T></strong> · {count}</summary>
        <div className="list">{entries.map(({ item, supplier, country, draft, eligible }) => {
          const website = websiteHref(item.proposed_website);
          const evidence = websiteHref(item.verification_evidence?.source_url);
          const verified = supplier?.verification_status === 'verified';
          const checked = activeSelection.includes(item.id);
          return <div className="list-item" key={item.id} style={{ flexWrap: 'wrap', gap: '12px' }}>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
              <input type="checkbox" aria-label={t('Select supplier') + ' ' + item.proposed_name} checked={checked} disabled={busy || !eligible}
                onChange={() => setSelected((ids) => checked ? ids.filter((id) => id !== item.id) : [...ids, item.id])} />
              <div>
                <strong>{website ? <a href={website} target="_blank" rel="noreferrer">{item.proposed_name} ↗</a> : item.proposed_name}</strong>
                <div className="muted">{country || <T>Country to confirm</T>} · <T>{title(supplier?.verification_status ?? 'unverified')}</T>{draft && <> · <RfqLink draft={draft} /></>}</div>
                <div className="muted">
                  {oneRelated(item.requirements)?.value}
                  {evidence && <>{' · '}<a href={evidence} target="_blank" rel="noreferrer"><T>Product evidence</T> ↗</a></>}
                </div>
              </div>
            </div>
            <div className="topbar-actions">
              {eligible && <button type="button" className="secondary-button" disabled={busy} onClick={() => changeCandidate(item, !verified)}>
                <T>{verified ? 'Mark unverified' : 'Mark verified'}</T>
              </button>}
              <button type="button" className="secondary-button" disabled={busy} onClick={() => changeCandidate(item)}>
                <T>Remove from request</T>
              </button>
            </div>
          </div>;
        })}</div>
      </details>;
    })}
    {error && <p role="alert"><T>{error}</T></p>}
    {issues.length > 0 && <ul>{issues.map(({ name, reason }, index) => <li key={name + index}>{name} · <T>{issueLabels[reason]}</T></li>)}</ul>}
    <div className="topbar-actions">
      <button type="button" className="primary-button" disabled={busy || !activeSelection.length && !includeArya} onClick={prepare}>
        <T>{busy ? 'Saving…' : 'Prepare RFQ drafts'}</T>
      </button>
      {prepared.length > 0 && <Link href={`/inquiries/${inquiryId}#inquiry-rfqs`}><T>Review supplier RFQs</T> ({prepared.length})</Link>}
    </div>
  </section>;
}
