import { T } from '@/components/language';
import { requestItems } from '@/lib/ui/request-items';
import { oneRelated } from '@/lib/data/relations';
import { notFound, redirect } from 'next/navigation';
import Link from 'next/link';
import { requireCustomerInquiryAccess } from '@/lib/ai/guards';
import AnswerClarificationForm from './answer-form';
import CustomerFileLink from './file-link';
import RetryProcessingButton from './retry-processing-button';
import ActivityTimeline from './activity-timeline';
import { getInquiryDisplayReference } from '@/lib/ui/inquiry-reference';


type Props = { params: Promise<{ id: string }> };

export default async function CustomerInquiryPage({ params }: Props) {
  const { id } = await params;
  const { supabase } = await requireCustomerInquiryAccess(id).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'Authentication required') {
      redirect(`/login?next=${encodeURIComponent(`/customer/inquiries/${id}#clarifications`)}`);
    }
    throw error;
  });

  const [inquiryResult, requirementsResult, clarificationsResult, filesResult, timelineResult] = await Promise.all([
    supabase.from('inquiries').select('id,reference,title,description,original_customer_text,normalized_information,status,created_at,current_version,updated_at,customers(name,company_name)').eq('id', id).single(),
    supabase.from('requirements').select('id,type,value,status,source,source_ref,admin_edited').eq('inquiry_id', id).order('created_at'),
    supabase.from('clarifications').select('id,requirement_id,question,answer,status,created_at').eq('inquiry_id', id).order('created_at', { ascending: false }),
    supabase.from('inquiry_files').select('id,original_name,mime_type,file_size,status,uploaded_at,processed_at').eq('inquiry_id', id).order('uploaded_at'),
    supabase.from('timeline_events').select('id,event_type,metadata,created_at').eq('inquiry_id', id).eq('visibility', 'customer').order('created_at', { ascending: true }),
  ]);

  if (inquiryResult.error || !inquiryResult.data) notFound();

  const customer = oneRelated(inquiryResult.data.customers);
  const customerName = customer?.company_name || customer?.name;
  const clarifications = (clarificationsResult.data ?? []).filter((item) => item.status === 'sent');
  const products = requestItems(inquiryResult.data.normalized_information, requirementsResult.data ?? [])
    .filter(item => item.description);
  const { data: latestQuote } = await supabase
    .from('customer_quotes')
    .select('id,reference,status,revision_number')
    .eq('inquiry_id', id)
    .in('status', ['sent','accepted','rejected','revision_requested','superseded'])
    .order('revision_number', { ascending: false })
    .limit(1)
    .maybeSingle();
  const timelineEvents = timelineResult.data ?? [];

  return (
    <main className="portal-shell inquiry-detail-page">
      <header className="topbar">
        <div>
          <Link className="back-icon-button" href="/customer" aria-label="Back to My Requests" title="Back to My Requests"><span aria-hidden="true">←</span></Link>
          <div className="eyebrow"><T>CUSTOMER PORTAL</T></div>
          <h1 className="title inquiry-display-reference" title={inquiryResult.data.reference}>{getInquiryDisplayReference(inquiryResult.data.reference, oneRelated(inquiryResult.data.customers)?.company_name || oneRelated(inquiryResult.data.customers)?.name, inquiryResult.data.created_at, inquiryResult.data.current_version, inquiryResult.data.updated_at)}</h1><div className="muted inquiry-reference-full">{inquiryResult.data.reference}</div>
          <div className="muted">{inquiryResult.data.title}</div>
        </div>
        <span className={`badge status-badge status-${inquiryResult.data.status}`}>{inquiryResult.data.status.replaceAll('_',' ')}</span>
      </header>

      <section className="detail-grid">
        <div className="detail-card">
          <div className="section-head"><h2><T>Your request</T></h2></div>
          <p className="detail-text">{inquiryResult.data.original_customer_text || inquiryResult.data.description || 'No request text available.'}</p>
        </div>
        <div className="detail-card">
          <div className="section-head"><h2><T>Attachments</T></h2></div>
          {(filesResult.data ?? []).length === 0 ? (
            <div className="empty"><T>No attachments.</T></div>
          ) : (
            <div className="list">
              {(filesResult.data ?? []).map((file) => (
                <div className="list-item" key={file.id}>
                  <div>
                    <strong>{file.original_name.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '')}</strong>
                    <div className="muted">{Math.round(file.file_size / 1024)} KB · {file.mime_type}</div>
                  </div>
                  <span className={`badge status-badge status-${file.status}`}>{file.status.replaceAll('_', ' ')}</span>
                  {file.status !== 'processing_failed' && <CustomerFileLink inquiryId={id} fileId={file.id} />}
                  {file.status === 'processing_failed' && (
                    <RetryProcessingButton inquiryId={id} />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {timelineEvents.some((event) => event.event_type === 'workflow_document_waiting_for_ai_provider') && (
        <section className="processing-notice" aria-live="polite">
          <div className="processing-notice-icon"><T>AI</T></div>
          <div>
            <strong><T>AI document processing is waiting for setup.</T></strong>
            <p>
              <T>This attachment is safely stored and does not need to be uploaded again. Image and scanned-document extraction requires the AI provider. Once it is configured, retry processing to continue the workflow.</T>
            </p>
          </div>
        </section>
      )}

      {products.length > 0 && <section className="section">
        <div className="section-head"><h2><T>Product summary</T></h2></div>
        <div className="detail-card customer-product-summary">
          {products.map(item => (
            <div key={item.index}>
              <strong>{item.description}</strong>
              {(item.model || item.quantity) && <div className="muted">{[item.model, item.quantity].filter(Boolean).join(' · ')}</div>}
            </div>
          ))}
        </div>
      </section>}


      <section className="section">
        <div className="section-head"><h2><T>Quotation</T></h2></div>
        {latestQuote ? (
          <div className="detail-card">
            <div>
              <div className="eyebrow"><T>CUSTOMER QUOTE</T></div>
              <h3>{latestQuote.reference}</h3>
              <p className="muted">Revision R{latestQuote.revision_number} · {latestQuote.status.replaceAll('_', ' ')}</p>
            </div>
            <Link className="secondary-button" href={`/customer/quotes/${id}`}><T>View quotation</T></Link>
          </div>
        ) : <div className="empty"><T>No quotation is available yet.</T></div>}
      </section>
      <section className="section">
        <div className="section-head">
          <div>
            <h2><T>Activity</T></h2>
            <p className="section-caption"><T>The latest steps are shown first. Open the timeline to see the full history.</T></p>
          </div>
        </div>
        <div className="detail-card">
          <ActivityTimeline events={timelineEvents} />
        </div>
      </section>

      <section className="section" id="clarifications">
        <div className="section-head"><h2><T>Action required</T></h2></div>
        {clarifications.length === 0 ? (
          <div className="empty"><T>There are no questions waiting for your answer.</T></div>
        ) : (
          clarifications.map((item) => (
            <div className="detail-card" key={item.id}>
              <div className="eyebrow"><T>CLARIFICATION</T></div>
              <h3><T>More information needed</T></h3>
              <p><T><T>Hello</T></T>{customerName ? ` ${customerName},` : ','}</p>
              <p><T>Thank you for your procurement request. Could you please help us with the information below so we can continue?</T></p>
              <p className="detail-text">{item.question}</p>
              <p><T>Thank you for your help.</T><br /><T>Kind regards,</T><br /><T>ARAT Procurement Team</T></p>
              <AnswerClarificationForm inquiryId={id} clarificationId={item.id} />
            </div>
          ))
        )}
      </section>
    </main>
  );
}
