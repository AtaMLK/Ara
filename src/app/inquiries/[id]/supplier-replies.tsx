import { DateText, T } from '@/components/language';
import { requireAdminPage } from '@/lib/data/admin';
import { oneRelated } from '@/lib/data/relations';
import { SupplierReplyAttachment } from './supplier-reply-attachment';

type Attachment = { fileName?: string; storagePath?: string; qualityFlags?: string[] };

export async function SupplierReplies({ inquiryId }: { inquiryId: string }) {
  const { supabase } = await requireAdminPage();
  const { data: replies, error } = await supabase.from('supplier_responses')
    .select('id,status,attachments,created_at,suppliers(legal_name),communications(subject,body,received_at,metadata),supplier_quotes(id,net_price,currency,quantity,availability,lead_time_text,incoterm,delivery_method,payment_terms,valid_until)')
    .eq('inquiry_id', inquiryId).order('created_at', { ascending: false }).limit(100);

  if (error) return <p role="alert"><T>Could not load supplier replies.</T></p>;
  if (!replies?.length) return null;

  return <section className="detail-card" style={{ display: 'grid', gap: '12px' }}>
    <h2><T>Supplier replies</T></h2>
    {replies.map((reply) => {
      const supplier = oneRelated(reply.suppliers);
      const email = oneRelated(reply.communications);
      const attachments: Attachment[] = Array.isArray(reply.attachments) ? reply.attachments : [];
      const quotes = reply.supplier_quotes ?? [];
      return <details key={reply.id} id={`supplier-reply-${reply.id}`} className="detail-card" open>
        <summary><strong>{supplier?.legal_name || email?.metadata?.from || <T>Supplier</T>}</strong>
          {' · '}<DateText value={email?.received_at || reply.created_at} />
        </summary>
        <p><strong>{email?.subject}</strong></p>
        {email?.body && <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{email.body}</p>}
        {attachments.length > 0 && <div className="topbar-actions">
          {attachments.map((attachment, index) => attachment.storagePath && <SupplierReplyAttachment key={attachment.storagePath}
            inquiryId={inquiryId} responseId={reply.id} index={index} fileName={attachment.fileName || 'Attachment'} />)}
        </div>}
        {quotes.length ? <div className="list">
          {quotes.map((quote) => <dl className="details" key={quote.id}>
            {quote.net_price != null && <div><dt><T>Supplier price</T></dt><dd>{quote.net_price} {quote.currency}</dd></div>}
            {quote.quantity != null && <div><dt><T>Quantity</T></dt><dd>{quote.quantity}</dd></div>}
            {quote.availability && <div><dt><T>Availability</T></dt><dd>{quote.availability}</dd></div>}
            {quote.lead_time_text && <div><dt><T>Supplier lead time</T></dt><dd>{quote.lead_time_text}</dd></div>}
            {(quote.incoterm || quote.delivery_method) && <div><dt><T>Supplier delivery terms</T></dt><dd>{[quote.incoterm, quote.delivery_method].filter(Boolean).join(' · ')}</dd></div>}
            {quote.payment_terms && <div><dt><T>Supplier payment terms</T></dt><dd>{quote.payment_terms}</dd></div>}
            {quote.valid_until && <div><dt><T>Valid until</T></dt><dd><DateText value={quote.valid_until} format="date" /></dd></div>}
          </dl>)}
        </div> : <p className="muted"><T>{reply.status === 'processed' ? 'No quotation lines could be extracted. Review the reply and attachments.' : 'Reply is waiting for quotation extraction.'}</T></p>}
      </details>;
    })}
  </section>;
}
