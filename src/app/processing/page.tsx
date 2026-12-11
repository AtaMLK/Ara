import { Localized, T } from '@/components/language';
import { matchesProductPage } from '@/lib/ui/part-number-match';
import { preferredSuppliers } from '@/lib/ui/supplier-priority';
import Link from 'next/link';
import {requireAdminPage,listInquiries} from '@/lib/data/admin';
import {WorkflowPanel} from '@/app/inquiries/[id]/workflow-panel';
import {displayText} from '@/lib/ui/display-text';
export default async function ProcessingPage({searchParams}:{searchParams:Promise<{inquiry?:string}>}){
 const params=await searchParams;const requests=await listInquiries();
 const selected=requests.find(row=>row.id===params.inquiry)??requests[0];
 const {supabase}=await requireAdminPage();
 const [executions,clarifications,reminders,research,alerts,models,candidates]=selected?await Promise.all([
  supabase.from('ai_executions').select('id,task_key,agent_id,status,attempt_count,error_code,error_message,created_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}).limit(20),
  supabase.from('clarifications').select('id,requirement_id,question,answer,status,created_at,sent_at,answered_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}),
  supabase.from('communications').select('metadata,sent_at').eq('inquiry_id',selected.id).eq('direction','outgoing').contains('metadata',{type:'clarification',reminder:true}),
  supabase.from('research_cases').select('id,status,created_at,completed_at').eq('inquiry_id',selected.id).order('created_at',{ascending:false}).limit(5),
  supabase.from('ai_alerts').select('id,alert_type,message,priority,created_at').eq('inquiry_id',selected.id).eq('status','open').order('created_at',{ascending:false}),
  supabase.from('requirements').select('value').eq('inquiry_id',selected.id).eq('type','model_part_number').eq('status','confirmed'),
  supabase.from('supplier_candidates').select('id,proposed_name,proposed_country,proposed_website,status').eq('inquiry_id',selected.id).not('status','in','(admin_removed,admin_rejected)'),
 ]):[];
 const latestCase=research?.data?.[0];
 const partNumbers=(models?.data??[]).map(row=>row.value.trim().toLowerCase()).filter(Boolean);
 const results=latestCase&&partNumbers.length
  ? await supabase.from('research_results').select('source_url,source_name,structured_data').eq('research_case_id',latestCase.id).order('confidence',{ascending:false})
  : null;
 const links=new Map<string,{url:string;name:string}>();
 for(const row of results?.data??[]){
  if(!row.source_url) continue;
  try{
   const url=new URL(row.source_url);
   if(!['https:','http:'].includes(url.protocol)) continue;
   if(!matchesProductPage(url,row.structured_data?.title,partNumbers)) continue;
   for(const key of [...url.searchParams.keys()]) if(key.startsWith('utm_')||key==='srsltid') url.searchParams.delete(key);
   links.set(url.href,{url:url.href,name:row.structured_data?.title||row.source_name||url.hostname});
  }catch{continue;}
 }
 const uniqueAlerts=[...new Map((alerts?.data??[]).filter(alert=>alert.alert_type!=='NO_SUPPLIER_CANDIDATES'||!candidates?.data?.length).reverse().map(alert=>[`${alert.alert_type}:${alert.message}`,alert])).values()]
  .sort((a,b)=>b.created_at.localeCompare(a.created_at)).slice(0,10);
 return <><header className="topbar"><div><div className="eyebrow"><T>ADMIN</T></div><h1 className="title"><T>Processing</T></h1><p className="muted"><T>Workflow controls and customer questions.</T></p></div><Link className="secondary-button" href="/notifications?view=alerts"><T>Processing alerts</T></Link></header><form className="filters"><Localized as="select" name="inquiry" defaultValue={selected?.id} aria-label="Request">{requests.map(row=><option key={row.id} value={row.id}>{row.reference} · {row.title}</option>)}</Localized><button className="secondary-button"><T>Open request</T></button></form>{selected&&<WorkflowPanel inquiryId={selected.id} status={selected.status} executions={executions?.data??[]} alerts={uniqueAlerts} candidates={preferredSuppliers(candidates?.data??[])} savedResults={[...links.values()].slice(0,10)} clarifications={(clarifications?.data??[]).map(row=>({...row,question:displayText(row.question),answer:row.answer,can_remind:Boolean(row.sent_at&&Date.now()-Date.parse(row.sent_at)>=3*24*60*60*1000),reminder_at:reminders?.data?.find(item=>item.metadata?.clarification_id===row.id)?.sent_at??null}))} researchCases={research?.data??[]}/>}</>;
}
