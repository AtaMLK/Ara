import { matchesProductPage } from '@/lib/ui/part-number-match';
import { isAryaWebsite, sourcingItemForCandidate, supplierCountry, type SourcingItem } from './sourcing';

const manufacturerSites: Record<string, string> = {
  'gminternational.com': 'GMI',
  'it.gminternational.com': 'GMI',
  'ctconline.com': 'CTC',
  'hansfordsensors.com': 'Hansford',
};

export function manufacturerBrandForModel(source: string, title: unknown, model: string) {
  try {
    const url = new URL(source);
    if (!supplierWebsiteForEvidence(url)) return undefined;
    const brand = manufacturerSites[url.hostname.replace(/^www\./, '')];
    return brand && matchesProductPage(url, title, [model]) ? brand : undefined;
  } catch {
    return undefined;
  }
}


export function parseEvidenceUrl(value: string) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

export function supplierWebsiteForEvidence(source: URL, claimedWebsite?: string) {
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) return undefined;
  if (!claimedWebsite) return source.origin;

  const claimed = parseEvidenceUrl(claimedWebsite);
  if (!claimed) return undefined;
  const sourceHost = source.hostname.replace(/^www\./, '');
  const supplierHost = claimed.hostname.replace(/^www\./, '');
  return sourceHost === supplierHost || sourceHost.endsWith('.' + supplierHost) ? claimed.href : undefined;
}

export function registeredSupplierForExactModel<T extends { id: string; website: string }>(
  source: string, title: unknown, modelNumbers: readonly string[], registered: readonly T[],
) {
  const url = parseEvidenceUrl(source);
  if (!url || !modelNumbers.length || !matchesProductPage(url, title, modelNumbers)) return undefined;
  const matches = registered.filter((supplier) => supplierWebsiteForEvidence(url, supplier.website));
  return matches.length === 1 ? matches[0] : undefined;
}

type Headquarters = { country: string; sourceUrl: string; excerpt: string };

function normalizeExcerpt(value: string) {
  return value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim();
}

export function corroboratedHeadquarters(
  location: Headquarters | null | undefined, website: string, sources: ReadonlyArray<{ sourceUrl: string; finding?: string | null }>,
) {
  if (!location) return undefined;
  const country = supplierCountry(location.country);
  const excerpt = normalizeExcerpt(location.excerpt);
  if (!country || !/\p{L}{3}/u.test(country) || excerpt.length > 240) return undefined;
  if (!/\b(?:headquarters|head office|registered office|registered address|genel merkez|sede legale|sede centrale|firmensitz|hauptsitz|siege social)\b/.test(excerpt)) return undefined;
  if (/\b(?:branches?|subsidiar(?:y|ies)|(?:regional|sales) office|offices)\b/.test(excerpt)) return undefined;

  const ending = excerpt.replace(/[,.\])]+$/, '');
  const countryText = normalizeExcerpt(country);
  if (!ending.endsWith(countryText) || /\p{L}/u.test(ending.charAt(ending.length - countryText.length - 1))) return undefined;

  const url = parseEvidenceUrl(location.sourceUrl);
  if (!url || !supplierWebsiteForEvidence(url, website)) return undefined;
  if (!sources.some((source) => source.sourceUrl === location.sourceUrl && normalizeExcerpt(source.finding ?? '').includes(excerpt))) return undefined;
  return { ...location, country };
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

export function supplierCandidateMatchesInquiry(
  candidate: Parameters<typeof supplierEvidenceMatchesItem>[0] & { requirement_id: string | null },
  items: readonly SourcingItem[],
) {
  const item = sourcingItemForCandidate(candidate.requirement_id, items);
  return item ? supplierEvidenceMatchesItem(candidate, item) : items.every((row) => !row.model);
}
