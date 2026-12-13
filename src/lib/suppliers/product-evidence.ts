import { matchesProductPage } from '@/lib/ui/part-number-match';
import { isAryaWebsite, type SourcingItem } from './sourcing';

const manufacturerSites: Record<string, string> = {
  'gminternational.com': 'GMI',
  'ctconline.com': 'CTC',
  'hansfordsensors.com': 'Hansford',
};

export function manufacturerBrandForModel(source: string, title: unknown, model: string) {
  try {
    const url = new URL(source);
    const brand = manufacturerSites[url.hostname.replace(/^www\./, '')];
    return brand && matchesProductPage(url, title, [model]) ? brand : undefined;
  } catch {
    return undefined;
  }
}

export function supplierEvidenceMatchesItem(candidate: {
  proposed_website?: string | null;
  match_evidence?: { part_number?: unknown; arya_represented_brand?: string } | null;
  verification_evidence?: { source_url?: string; source_name?: string } | null;
}, item: SourcingItem) {
  if (candidate.match_evidence?.arya_represented_brand && isAryaWebsite(candidate.proposed_website)) {
    if (item.brand && candidate.match_evidence.arya_represented_brand !== item.aryaBrand) return false;
    if (candidate.match_evidence.part_number == null) return !item.model;
  }
  if (!item.model) return true;
  const part = candidate.match_evidence?.part_number;
  if (typeof part === 'string') return part.trim().toLowerCase() === item.model.toLowerCase();
  const url = candidate.verification_evidence?.source_url;
  if (!url) return false;
  try {
    return matchesProductPage(new URL(url), candidate.verification_evidence?.source_name, [item.model]);
  } catch {
    return false;
  }
}
