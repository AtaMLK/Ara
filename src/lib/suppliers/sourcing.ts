export const aryaWebsite = 'https://www.aryaautomation.com/';

export function isAryaWebsite(value: string | null | undefined) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol)
      && url.hostname.replace(/^www\./, '') === 'aryaautomation.com';
  } catch {
    return false;
  }
}

const representedBrands = [
  { name: 'GMI', aliases: /\b(?:gmi|g\s*\.?\s*m\s*\.?\s*international)\b/i },
  { name: 'CTC', aliases: /\b(?:ctc|connection technology center)\b/i },
  { name: 'Hansford', aliases: /\bhansford(?: sensors)?\b/i },
];

export function representedAryaBrand(brand: string | undefined, product: string) {
  const value = brand || product;
  const matches = representedBrands.filter((entry) => entry.aliases.test(value));
  return matches.length === 1 ? matches[0].name : undefined;
}

type Requirement = { id: string; type: string; value: string; source_ref?: string | null };

// Items in old inquiries can share an empty source_ref. A detail on such a
// request belongs to an item only if the item can be identified unambiguously.
export function confirmedSourcingItems(requirements: Requirement[]) {
  const products = requirements.filter((row) => row.type === 'product' && row.value.trim());
  const models = requirements.filter((row) => row.type === 'model_part_number' && row.value.trim());
  const anchors = [...products, ...models.filter((model) => !products.some((product) =>
    model.source_ref ? product.source_ref === model.source_ref : products.length === 1 && !product.source_ref,
  ))];

  return anchors.map((anchor) => {
    const related = requirements.filter((row) => row.id === anchor.id || (anchor.source_ref
      ? row.source_ref === anchor.source_ref
      : anchors.length === 1 && !row.source_ref));
    const model = related.find((row) => row.type === 'model_part_number')?.value.trim();
    const brand = related.map((row) => row.type === 'specification' ? row.value.match(/^brand\s*:\s*(.+)$/i)?.[1]?.trim() : null).find(Boolean) || undefined;
    const product = anchor.type === 'product' ? anchor.value.trim() : '';
    const quantity = related.find((row) => row.type === 'quantity')?.value.trim();
    const quantityMatch = quantity?.match(/^([0-9]+(?:[.,][0-9]+)?)(?:\s+\p{L}.*)?$/u);

    return {
      requirementId: anchor.id,
      requirementIds: related.map((row) => row.id),
      product,
      model,
      brand,
      aryaBrand: representedAryaBrand(brand, product),
      quantity,
      numericQuantity: quantityMatch ? Number(quantityMatch[1].replace(',', '.')) : null,
      specifications: related.filter((row) => row.type === 'specification' && !/^brand\s*:/i.test(row.value)).map((row) => row.value),
    };
  });
}

export type SourcingItem = ReturnType<typeof confirmedSourcingItems>[number];

export function sourcingItemForCandidate(requirementId: string | null, items: readonly SourcingItem[]) {
  return requirementId
    ? items.find((item) => item.requirementIds.includes(requirementId))
    : items.length === 1 ? items[0] : undefined;
}

function countryKey(value?: string | null) {
  return typeof value === 'string' ? value.trim().toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '') : '';
}

const europeanCodes = 'AL AD AT BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB VA'.split(' ');
const englishCountries = new Intl.DisplayNames('en', { type: 'region' });
const turkishCountries = new Intl.DisplayNames('tr', { type: 'region' });
const europe = new Set(europeanCodes.flatMap((code) => [code, englishCountries.of(code), turkishCountries.of(code)])
  .map(countryKey));
for (const alias of ['czech republic', 'united kingdom', 'uk', 'great britain', 'holland', 'italia']) europe.add(alias);

export function supplierRegion(country: string | null | undefined) {
  const value = countryKey(country);
  if (!value || ['unknown', 'unspecified', 'unconfirmed', 'not confirmed', 'n/a', '—', '-'].includes(value)) return 'unknown';
  if (['tr', 'tur', 'turkey', 'turkiye'].includes(value)) return 'turkey';
  if (europe.has(value)) return 'europe';
  return 'other';
}

export function supplierCountry(primary?: string | null, reported?: string | null) {
  if (primary && supplierRegion(primary) !== 'unknown') return primary.trim();
  return reported && supplierRegion(reported) !== 'unknown' ? reported.trim() : null;
}
