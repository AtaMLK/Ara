import { T } from '@/components/language';
import { oneRelated } from '@/lib/data/relations';
import { listRfqs } from '@/lib/data/admin';
import { ApproveRfqButton, SendRfqButton } from './approve-button';

type Props = { searchParams: Promise<{ q?: string; status?: string }> };

function label(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export default async function RfqsPage({ searchParams }: Props) {
  const params = await searchParams;
  const items = await listRfqs(params.q, params.status);

  return (
    <>
      <header className="topbar">
        <div><div className="eyebrow"><T>ADMIN</T></div><h1 className="title"><T>RFQs</T></h1><div className="muted">Supplier requests for quotation</div></div>
      </header>

      <form className="filters">
        <input name="q" defaultValue={params.q} placeholder="Search subject…" />
        <select name="status" defaultValue={params.status ?? 'all'}>
          <option value="all"><T>All statuses</T></option><option value="draft"><T>Draft</T></option><option value="pending_approval"><T>Pending Approval</T></option><option value="approved"><T>Approved</T></option><option value="sent"><T>Sent</T></option><option value="completed"><T>Completed</T></option><option value="cancelled"><T>Cancelled</T></option>
        </select>
        <button className="secondary-button"><T>Filter</T></button>
      </form>

      <section className="section">
        <div className="table">
          <div className="row header"><div><T>RFQ</T></div><div><T>Supplier</T></div><div><T>Status</T></div><div><T>Created</T></div></div>
          {items.length === 0 ? <div className="empty">No RFQs found.</div> : items.map((item) => (
            <div className="row" key={item.id}>
              <div><strong>{item.rfq_code || 'Supplier quotation request'}</strong><div>{item.subject || 'Untitled RFQ'}</div><div className="muted">{oneRelated(item.inquiries)?.reference ?? '—'}</div></div>
              <div>{oneRelated(item.suppliers)?.legal_name ?? '—'}</div>
              <div><span className="badge">{label(item.status)}</span></div>
              <div className="action-cell">{new Date(item.created_at).toLocaleDateString('en-GB')}{item.status === 'pending_approval' && <ApproveRfqButton id={item.id} />}{item.status === 'approved' && <SendRfqButton id={item.id} />}</div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
