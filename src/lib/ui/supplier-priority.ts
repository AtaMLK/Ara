export function isAryaCatalog(value: string | null | undefined) {
  try {
    return ['aryaautomation.com', 'www.aryaautomation.com'].includes(new URL(value ?? '').hostname);
  } catch {
    return false;
  }
}

export function supplierPriority(country: string | null | undefined, website: string | null | undefined) {
  if (isAryaCatalog(website)) return 0;
  return /^(turkey|türkiye|turkiye|turkish|tr)$/i.test(country?.trim() ?? '') ? 1 : 2;
}

export function preferredSuppliers<T extends {
  proposed_country: string | null;
  proposed_website: string | null;
}>(candidates: readonly T[]) {
  const best = Math.min(...candidates.map((item) => supplierPriority(item.proposed_country, item.proposed_website)));
  return candidates.filter((item) => supplierPriority(item.proposed_country, item.proposed_website) === best);
}
