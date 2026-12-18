import { supplierRegion, type SourcingItem } from './sourcing';

const copy = {
  tr: {
    subject: 'Teklif talebi',
    greeting: (name: string) => `${name} ekibi merhaba,`,
    introduction: (count: number) => `Aşağıdaki ${count === 1 ? 'ürün' : 'ürünler'} için fiyat teklifinizi ve tahmini teslim tarihini paylaşabilir misiniz?`,
    quantity: 'Miktar', pieces: 'adet',
    closing: 'Saygılarımızla,', signature: 'Satın Alma Departmanı',
  },
  en: {
    subject: 'Request for quotation',
    greeting: (name: string) => `Dear ${name} team,`,
    introduction: (count: number) => `Could you please provide your quotation and estimated delivery date for the following ${count === 1 ? 'item' : 'items'}?`,
    quantity: 'Quantity', pieces: 'pcs',
    closing: 'Kind regards,', signature: 'Purchase Department',
  },
};

export function renderSupplierRfq(name: string, country: string | null, items: readonly SourcingItem[]) {
  const wording = copy[supplierRegion(country) === 'turkey' ? 'tr' : 'en'];
  const models = items.map((item) => item.model || item.product).join(', ').replace(/[\r\n]+/g, ' ');
  const subject = models ? `${wording.subject} — ${models.slice(0, 150)}` : wording.subject;
  const lines = items.map((item) => {
    const quantity = item.quantity?.replace(/^(\d+(?:[.,]\d+)?)\s*(?:pcs?\.?|pieces?|units?|ea\.?|adet)$/i, `$1 ${wording.pieces}`);
    const specifications = item.model ? [] : item.specifications;
    return [
      '• ' + [item.brand, item.model || item.product].filter(Boolean).join(' — '),
      quantity && `  ${wording.quantity} — ${quantity}`,
      ...specifications.map((specification) => '  ' + specification),
    ].filter(Boolean).join('\n');
  });
  return { subject, body: [wording.greeting(name), '', wording.introduction(items.length), '', ...lines, '', wording.closing, wording.signature].join('\n') };
}
