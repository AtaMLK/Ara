import 'server-only';

import { ToolError } from '@/lib/errors';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { aryaWebsite, confirmedSourcingItems } from './sourcing';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export async function findAryaSupplier(supabase: AdminClient) {
  const rootUrls = ['https://', 'http://'].flatMap((scheme) =>
    ['www.aryaautomation.com', 'aryaautomation.com'].flatMap((host) => [scheme + host, scheme + host + '/']),
  );
  const { data: websites, error: websiteError } = await supabase.from('supplier_websites')
    .select('id,supplier_id').eq('is_primary', true).in('url', rootUrls);
  if (websiteError) throw new ToolError('TRANSIENT', websiteError.message);
  if (!websites?.length) return null;

  const { data: suppliers, error } = await supabase.from('suppliers')
    .select('id,legal_name,primary_country,primary_website_id,verification_status')
    .in('id', websites.map((website) => website.supplier_id))
    .eq('status', 'active').is('deleted_at', null).is('canonical_supplier_id', null).eq('identity_needs_review', false);
  if (error) throw new ToolError('TRANSIENT', error.message);
  const registered = (suppliers ?? []).filter((supplier) =>
    websites.some((website) => website.supplier_id === supplier.id && website.id === supplier.primary_website_id),
  );
  if (registered.length === 1) return registered[0];
  const verified = (registered.length ? registered : suppliers ?? []).filter((supplier) => supplier.verification_status === 'verified');
  return verified.length === 1 ? verified[0] : null;
}

export async function assignRepresentedItemsToArya(
  supabase: AdminClient,
  inquiryId: string,
  items: ReturnType<typeof confirmedSourcingItems>,
) {
  const represented = items.filter((item) => item.aryaBrand);
  if (!represented.length) return { assigned: 0, missingSupplier: false };
  const supplier = await findAryaSupplier(supabase);
  if (!supplier) return { assigned: 0, missingSupplier: true };

  const { data: previous, error: readError } = await supabase.from('supplier_candidates')
    .select('id,requirement_id,status,match_evidence').eq('inquiry_id', inquiryId).eq('supplier_id', supplier.id);
  if (readError) throw new ToolError('TRANSIENT', readError.message);
  let assigned = 0;

  for (const item of represented) {
    const prior = previous?.find((row) => row.requirement_id && item.requirementIds.includes(row.requirement_id));
    if (prior && ['admin_removed', 'admin_rejected'].includes(prior.status)) continue;
    const matchEvidence = { ...prior?.match_evidence, arya_represented_brand: item.aryaBrand, part_number: item.model ?? null };
    if (prior) {
      const { error } = await supabase.from('supplier_candidates').update({ match_evidence: matchEvidence })
        .eq('id', prior.id).in('status', ['proposed', 'finalized']);
      if (error) throw new ToolError('TRANSIENT', error.message);
    } else {
      const { error } = await supabase.from('supplier_candidates').upsert({
        inquiry_id: inquiryId,
        supplier_id: supplier.id,
        requirement_id: item.requirementId,
        proposed_name: supplier.legal_name,
        proposed_country: supplier.primary_country,
        proposed_website: aryaWebsite,
        status: 'proposed',
        match_evidence: matchEvidence,
        verification_evidence: { source_url: aryaWebsite },
      }, { onConflict: 'inquiry_id,proposed_name,requirement_id', ignoreDuplicates: true });
      if (error) throw new ToolError('TRANSIENT', error.message);
    }
    assigned++;
  }

  return { assigned, missingSupplier: false };
}
