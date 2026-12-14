import { DateText, T } from '@/components/language';
import InquiryFileActions from '@/components/InquiryFileActions';
import Link from 'next/link';
import {notFound} from 'next/navigation';
import { InquiryRfqs } from '@/app/rfqs/inquiry-rfqs';
import { SupplierCandidates } from './supplier-candidates';
import { SupplierReplies } from './supplier-replies';
import {requireAdminPage,listRfqs} from '@/lib/data/admin';
import {oneRelated} from '@/lib/data/relations';
import {getInquiryDisplayReference} from '@/lib/ui/inquiry-reference';
import {displayText,quoteDisplayReference} from '@/lib/ui/display-text';
import {requestItems} from '@/lib/ui/request-items';
import { confirmedSourcingItems } from '@/lib/suppliers/sourcing';
import { supplierCandidateMatchesInquiry } from '@/lib/suppliers/product-evidence';
import RequestItemsTable from '@/components/RequestItemsTable';
import {InquiryEditForm} from './edit-form';

export default async function InquiryDetailPage({params}:{params:Promise<{id:string}>}){
 const {id}=await params;
 const {supabase}=await requireAdminPage();
 const [request,requirements,files,quotes,executions,candidates,questions,replies,rfqs]=await Promise.all([
  supabase.from('inquiries').select('id,reference,title,description,original_customer_text,normalized_information,status,priority,current_version,created_at,updated_at,customers(name,company_name,email,country)').eq('id',id).single(),
  supabase.from('requirements').select('id,type,value,status,source_ref,admin_edited').eq('inquiry_id',id).order('created_at'),
  supabase.from('inquiry_files').select('id,original_name,mime_type,file_size,status').eq('inquiry_id',id).order('uploaded_at'),
  supabase.from('customer_quotes').select('id,reference,display_reference,status,currency').eq('inquiry_id',id).order('created_at',{ascending:false}),
  supabase.from('ai_executions').select('task_key,status,output_ref,error_message').eq('inquiry_id',id).order('created_at',{ascending:false}).limit(20),
  supabase.from('supplier_candidates').select('id,supplier_id,requirement_id,proposed_name,proposed_country,proposed_website,status,match_evidence,verification_evidence,requirements(value),suppliers(primary_country,verification_status,identity_needs_review)').eq('inquiry_id',id).not('status','in','(admin_removed,admin_rejected)'),
  supabase.from('clarifications').select('question,status,sent_at').eq('inquiry_id',id).in('status',['draft','pending_approval','sent']).order('created_at',{ascending:false}).limit(1),
  supabase.from('clarifications').select('id,question,answer,answered_at').eq('inquiry_id',id).eq('status','answered').order('answered_at',{ascending:false}),
  listRfqs(undefined,undefined,id),
 ]);
 if(request.error||!request.data)notFound();
 if(requirements.error||files.error||quotes.error)throw new Error('Could not load request details.');
 const inquiry=request.data,customer=oneRelated(inquiry.customers);
 const reference=getInquiryDisplayReference(inquiry.reference,null,inquiry.created_at,inquiry.current_version,inquiry.updated_at);
 const items=requestItems(inquiry.normalized_information,requirements.data??[]);
 const sourcingItems=confirmedSourcingItems((requirements.data??[]).filter(row=>row.status==='confirmed'));
 const supplierCount=new Set((candidates.data??[]).filter(row=>supplierCandidateMatchesInquiry(row,sourcingItems))
  .map(row=>row.supplier_id??row.proposed_name.trim().toLowerCase())).size;
 const drafts=rfqs.filter(row=>['draft','pending_approval','approved'].includes(row.status))
  .map(row=>({id:row.id,supplierId:row.supplier_id,website:row.suppliers?.website_url}));
 const pendingRfq=rfqs.find(row=>row.status==='pending_approval');
 const label=(value:string)=>value.replaceAll('_',' ').replace(/\b\w/g,c=>c.toUpperCase());
 const latest=executions.data?.find(run=>run.status==='running'||run.status==='queued'||run.status==='failed')??executions.data?.[0];
 const research=executions.data?.find(run=>run.task_key.endsWith(':research')&&run.status==='succeeded');
 const researchCount=typeof research?.output_ref?.result_count==='number'?research.output_ref.result_count:null;
 const noCandidates=latest?.status==='succeeded'&&latest.output_ref?.reason==='no_supplier_candidates_supported_by_research';
 const waitingForCustomer=inquiry.status==='clarification_required';
 const stage=latest?.task_key.split(':').at(-1);
 const workflowUnavailable=Boolean(executions.error||candidates.error);
 const question=questions.data?.[0];
 const nextAction=workflowUnavailable?'Check the Processing page for details.'
  :question?.status==='draft'?'Review and approve the question in Processing, then send it to the customer.'
  :question?.status==='pending_approval'?'Send the approved clarification email from Processing.'
  :question?.status==='sent'||(waitingForCustomer&&!replies.data?.length)?'Wait for the customer’s clarification reply.'
  :pendingRfq?'Review the RFQ awaiting approval.'
  :noCandidates?'Review the requested specifications and confirm the exact model before continuing supplier research.'
  :latest?.status==='failed'||latest?.status==='queued'&&latest.error_message?'Review the error and retry from Processing.'
  :latest?.status==='running'?'The workflow is currently running.'
  :latest?.status==='queued'||!latest?'Workflow is queued.'
  :['select_suppliers','review_default_rfq'].includes(latest?.output_ref?.next_action)?'Review the suppliers and choose which should receive an RFQ.'
  :'Open Processing to review available actions.';
 const original=(inquiry.original_customer_text||inquiry.description||'').replace(/\\+r\\+n|\\+n|\\+r/g,'\n');
 return <div className="inquiry-page">
  <Link className="back-link" href="/inquiries"><T>← Inquiries</T></Link>
  <header className="inquiry-heading"><div><div className="eyebrow">{reference}</div><h1>{displayText(inquiry.title)||'Customer request'}</h1><p>{customer?.company_name||customer?.name||'Customer'} <span>·</span> {new Date(inquiry.created_at).toLocaleDateString('en-GB')}</p></div><div className="topbar-actions"><span className="badge"><T>{label(inquiry.status)}</T></span><InquiryEditForm inquiryId={id} title={displayText(inquiry.title)} description={displayText(inquiry.description)} version={inquiry.current_version}/></div></header>
  <section className="detail-card" aria-label="Workflow status">
   <div className="section-head"><h2><T>Workflow</T></h2><Link href={`/processing?inquiry=${id}`}><T>Open Processing</T></Link></div>
   <p>{workflowUnavailable?'Workflow status unavailable.':latest&&stage?`${label(stage)} · ${label(latest.status)}`:'No workflow has run yet.'}</p>
   {!workflowUnavailable&&<p className="muted">{researchCount!==null?`${researchCount} web results · `:''}{supplierCount} supplier candidates.</p>}
   {noCandidates&&<p>No supplier candidate was supported by the available research.</p>}
   {latest?.status!=='succeeded'&&latest?.error_message&&<p className="muted"><T>{displayText(latest.error_message.slice(0,240))}</T></p>}
   {question?.status==='sent'&&question.sent_at&&<p role="status"><strong><T>Email sent to customer</T></strong> · {new Date(question.sent_at).toLocaleDateString('en-GB',{timeZone:'Europe/Istanbul'})} · Awaiting reply</p>}
   {question&&<p><strong>Customer clarification</strong> {displayText(question.question)}</p>}
   <p><T>{nextAction}</T></p>
  </section>
  {!!replies.data?.length && <section className="detail-card">
   <div className="section-head"><h2><T>Customer replies</T></h2></div>
   <div className="list">{replies.data.map(reply => <article className="list-item" key={reply.id}>
    <div><p className="muted">{reply.question}</p><p style={{ whiteSpace: 'pre-wrap' }}>{reply.answer}</p>
    {reply.answered_at && <small><DateText value={reply.answered_at}/></small>}</div>
   </article>)}</div>
  </section>}
  <section className="inquiry-product-section"><div className="section-head"><h2><T>Requested products</T></h2><span className="muted">{items.length} {items.length===1?'item':'items'}</span></div><RequestItemsTable items={items} inquiryId={id}/></section>
  <SupplierCandidates key={id} inquiryId={id} candidates={candidates.data??[]} items={sourcingItems} drafts={drafts}/>
  <InquiryRfqs inquiryId={id} items={rfqs}/>
  <SupplierReplies inquiryId={id}/>
  <div className="inquiry-secondary">
   <section className="detail-card"><div className="section-head"><h2><T>Customer</T></h2></div><dl className="details"><div><dt><T>Name</T></dt><dd>{customer?.company_name||customer?.name||'—'}</dd></div><div><dt><T>Email</T></dt><dd>{customer?.email||'—'}</dd></div><div><dt><T>Country</T></dt><dd>{customer?.country||'—'}</dd></div></dl></section>
   <section className="detail-card"><div className="section-head"><h2><T>Quotations</T></h2></div>{quotes.data?.length?quotes.data.map(quote=><Link className="inquiry-quote-link" key={quote.id} href={'/quotes/'+quote.id}><strong>{quoteDisplayReference(quote.reference,quote.display_reference)}</strong><span className="badge">{label(quote.status)}</span></Link>):<p className="muted">No quotations yet.</p>}</section>
  </div>
  {!!files.data?.length&&<section className="detail-card inquiry-attachments"><div className="section-head"><h2>Customer attachments</h2><span className="muted">{files.data.length} file{files.data.length===1?'':'s'}</span></div>{files.data.map(file=><div className="inquiry-attachment-row" key={file.id}><div><strong>{displayText(file.original_name)}</strong><small>{Math.round(file.file_size/1024)} KB</small></div><InquiryFileActions inquiryId={id} file={file}/></div>)}</section>}
  {original&&<details className="inquiry-source"><summary>Original customer message</summary><p className="detail-text">{displayText(original)}</p></details>}
 </div>;
}
