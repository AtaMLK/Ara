import { T } from '@/components/language';
import { listRfqs } from '@/lib/data/admin';
import { RfqDraftDetails } from './draft-details';

type Props = { searchParams: Promise<{ q?: string; status?: string }> };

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
        {items.length === 0 ? <div className="empty"><T>No RFQs found.</T></div> : <div style={{ display: 'grid', gap: '12px' }}>{items.map((item) => <RfqDraftDetails key={item.id} item={item} />)}</div>}
      </section>
    </>
  );
}
