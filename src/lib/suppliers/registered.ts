import 'server-only';

import { ToolError } from '@/lib/errors';
import type { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { parseEvidenceUrl, supplierWebsiteForEvidence } from './product-evidence';
import { supplierCountry } from './sourcing';

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

function websiteKeys(sources: readonly string[]) {
  const keys = new Set<string>();
  for (const source of sources) {
    const url = parseEvidenceUrl(source);
    if (!url || !supplierWebsiteForEvidence(url)) continue;
    const labels = url.hostname.replace(/^www\./, '').split('.');
    keys.add(url.href);
    for (let offset = 0; offset < labels.length - 1; offset++) {
      const domain = labels.slice(offset).join('.');
      for (const scheme of ['https://', 'http://']) {
        for (const host of [domain, 'www.' + domain]) {
          keys.add(scheme + host);
          keys.add(scheme + host + '/');
        }
      }
    }
  }
  return [...keys];
}

export async function registeredSuppliersForSources(supabase: AdminClient, sources: readonly string[]) {
  const keys = websiteKeys(sources);
  if (!keys.length) return [];

  const websites: Array<{ id: string; supplier_id: string; url: string }> = [];
  for (let offset = 0; offset < keys.length; offset += 100) {
    const { data, error } = await supabase.from('supplier_websites')
      .select('id,supplier_id,url').eq('is_primary', true).in('url', keys.slice(offset, offset + 100));
    if (error) throw new ToolError('TRANSIENT', error.message);
    websites.push(...(data ?? []));
  }
  if (!websites.length) return [];

  const { data: suppliers, error } = await supabase.from('suppliers')
    .select('id,legal_name,primary_country,primary_website_id,verification_status,supplier_sources(source_type,source_url,evidence)')
    .eq('status', 'active').eq('identity_needs_review', false).is('deleted_at', null).is('canonical_supplier_id', null)
    .in('id', [...new Set(websites.map((site) => site.supplier_id))]);
  if (error) throw new ToolError('TRANSIENT', error.message);

  return (suppliers ?? []).flatMap((supplier) => {
    const site = websites.find((row) => row.supplier_id === supplier.id && row.id === supplier.primary_website_id);
    if (!site) return [];
    const country = supplierCountry(supplier.primary_country);
    const countryEvidence = supplier.supplier_sources.find((source) => {
      const url = parseEvidenceUrl(source.source_url ?? '');
      if (!url || !supplierWebsiteForEvidence(url, site.url)) return false;
      return source.source_type === 'Admin identity review'
        || (source.source_type === 'Official supplier location' && source.evidence?.country === country);
    });
    if (!countryEvidence && supplier.verification_status !== 'verified') return [];
    return [{ id: supplier.id, legalName: supplier.legal_name, website: site.url, countrySourceUrl: country ? countryEvidence?.source_url : null }];
  });
}
