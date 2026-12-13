import { Localized, T } from '@/components/language';
import { SupplierCandidates } from '@/app/inquiries/[id]/supplier-candidates';
import Link from 'next/link';
import {requireAdminPage,listInquiries} from '@/lib/data/admin';
import {WorkflowPanel} from '@/app/inquiries/[id]/workflow-panel';
import { confirmedSourcingItems } from '@/lib/suppliers/sourcing';
import {displayText} from '@/lib/ui/display-text';
export default async function ProcessingPage({searchParams}:{searchParams:Promise<{inquiry?:string}>}){
 const params=await searchParams;const requests=await listInquiries();
 const selected=requests.find(row=>row.id===params.inquiry)??requests[0];
 const {supabase}=await requireAdminPage();
 const [executions,clarifications,reminders,research,alerts,candidates,requirements]=selected?await Promise.all([
  supabase.from('ai_executions').select('id,task_key,agent_id,status,attempt_count,error_code,error_message,created_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}).limit(20),
  supabase.from('clarifications').select('id,requirement_id,question,answer,status,created_at,sent_at,answered_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}),
  supabase.from('communications').select('metadata,sent_at').eq('inquiry_id',selected.id).eq('direction','outgoing').contains('metadata',{type:'clarification',reminder:true}),
  supabase.from('research_cases').select('id,status,created_at,completed_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}).limit(5),
  supabase.from('ai_alerts').select('id,alert_type,message,priority,created_at').eq('inquiry_id',selected.id).eq('status','open').order('created_at',{ascending:false}),

  supabase.from('supplier_candidates').select('id,supplier_id,requirement_id,proposed_name,proposed_country,proposed_website,status,match_evidence,verification_evidence,requirements(value),suppliers(primary_country,verification_status,identity_needs_review)').eq('inquiry_id',selected.id).not('status','in','(admin_removed,admin_rejected)'),
  supabase.from('requirements').select('id,type,value,source_ref').eq('inquiry_id',selected.id).eq('status','confirmed').order('created_at', {ascending:true}),
 ]):[];
 const uniqueAlerts=[...new Map((alerts?.data??[]).filter(alert=>alert.alert_type!=='NO_SUPPLIER_CANDIDATES'||!candidates?.data?.length).reverse().map(alert=>[`${alert.alert_type}:${alert.message}`,alert])).values()]
  .sort((a,b)=>b.created_at.localeCompare(a.created_at)).slice(0,10);
 const reminderCutoff = new Date().getTime() - 3 * 24 * 60 * 60 * 1000;
 return <><header className="topbar"><div><div className="eyebrow"><T>ADMIN</T></div><h1 className="title"><T>Processing</T></h1><p className="muted"><T>Workflow controls and customer questions.</T></p></div><div className="topbar-actions">{selected&&<Link className="secondary-button" href={`/inquiries/${selected.id}#inquiry-rfqs`}><T>Review supplier RFQs</T></Link>}<Link className="secondary-button" href="/notifications?view=alerts"><T>Processing alerts</T></Link></div></header><form className="filters"><Localized as="select" name="inquiry" defaultValue={selected?.id} aria-label="Request">{requests.map(row=><option key={row.id} value={row.id}>{row.reference} · {row.title}</option>)}</Localized><button className="secondary-button"><T>Open request</T></button></form>{selected&&<WorkflowPanel inquiryId={selected.id} status={selected.status} executions={executions?.data??[]} alerts={uniqueAlerts} clarifications={(clarifications?.data??[]).map(row=>({...row,question:displayText(row.question),answer:row.answer,can_remind:Boolean(row.sent_at&&Date.parse(row.sent_at)<=reminderCutoff),reminder_at:reminders?.data?.find(item=>item.metadata?.clarification_id===row.id)?.sent_at??null}))} researchCases={research?.data??[]}/>} {selected&&<SupplierCandidates key={selected.id} inquiryId={selected.id} candidates={candidates?.data??[]} items={confirmedSourcingItems(requirements?.data??[])}/>}</>;
}
