import { T } from '@/components/language';
import Link from 'next/link';
import { CandidatePanel } from '../inquiries/[id]/candidate-panel';
import { requireAdminPage } from '@/lib/data/admin';
import { displayText } from '@/lib/ui/display-text';
import { listSuppliers } from '@/lib/data/admin';
import SupplierIdentityReview from './identity-review';

type Props = { searchParams: Promise<{ q?: string; status?: string; quality?: string; view?: string }> };

function label(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export default async function SuppliersPage({ searchParams }: Props) {
  const params = await searchParams;
  const showCandidates = params.view === 'candidates';
  const { supabase } = await requireAdminPage();
  const candidates = showCandidates ? await supabase.from('supplier_candidates').select('id,inquiry_id,proposed_name,proposed_country,proposed_website,status,match_evidence,availability_evidence,verification_evidence').eq('status','proposed').order('created_at',{ascending:false}) : null;
  if (candidates?.error) throw candidates.error;
  const items = showCandidates ? [] : await listSuppliers(params.q, params.status, params.quality);

  return (
    <>
      <header className="topbar">
        <div><div className="eyebrow"><T>ADMIN</T></div><h1 className="title"><T>Suppliers</T></h1><div className="muted"><T>Supplier database and verification</T></div></div>
      </header>

      <nav className="notification-tabs" aria-label="Supplier view"><Link href="/suppliers">Supplier directory</Link><Link href="/suppliers?view=candidates">Candidates to review</Link></nav>
      {showCandidates ? <CandidatePanel candidates={(candidates?.data ?? []).map(row => ({ ...row, proposed_name: displayText(row.proposed_name) }))} /> : <>
      <form className="filters">
        <input name="q" defaultValue={params.q} placeholder="Search supplier…" />
        <select name="status" defaultValue={params.status ?? 'all'}>
          <option value="all"><T>All statuses</T></option><option value="active"><T>Active</T></option><option value="inactive"><T>Inactive</T></option>
        </select>
        <select name="quality" defaultValue={params.quality ?? 'primary'} aria-label="Supplier identity view">
          <option value="primary">Primary suppliers</option><option value="review">Identity review required</option>
          <option value="duplicates">Duplicate records</option><option value="all">All records</option>
        </select>
        <button className="secondary-button"><T>Filter</T></button>
      </form>

      <section className="section">
        {params.quality === 'review' && <p className="notice-box">These records need a confirmed company identity before new RFQs can be sent. Historical records are preserved.</p>}
        {params.quality === 'duplicates' && <p className="notice-box">Duplicate records are inactive aliases. Their historical quotes and correspondence remain linked to the original records.</p>}
        <div className="table">
          <div className="row header"><div><T>Supplier</T></div><div><T>Country</T></div><div><T>Verification</T></div><div><T>Status</T></div></div>
          {items.length === 0 ? <div className="empty">No suppliers found.</div> : items.map((item) => (
            <div className="row" key={item.id}>
              <div><strong>{item.legal_name}</strong><div className="muted">{label(item.supplier_type)}</div>
                {item.identity_needs_review && <><p className="error-inline">{item.identity_review_reason}</p><SupplierIdentityReview supplier={item} /></>}
              </div>
              <div>{item.primary_country}</div>
              <div><span className="badge">{item.canonical_supplier_id?'Duplicate record':item.identity_needs_review?'Identity review required':label(item.verification_status)}</span></div>
              <div><span className="badge">{label(item.status)}</span></div>
            </div>
          ))}
        </div>
      </section></>}
    </>
  );
}
