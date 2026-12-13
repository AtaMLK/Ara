import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractText, getDocumentProxy } from 'unpdf';
import { buildQuotePdf } from '../src/lib/quotes/quote-pdf.ts';

test('customer quotation attachment is stable for a retry and contains approved quantities, prices and terms', async () => {
  const input = {
    reference: 'Q-1412-1', customer: 'Çağrı Otomasyon', currency: 'EUR', preparedAt: '2026-12-13T20:00:00Z',
    validUntil: '2026-12-31',
    lines: [{ product: 'Dual-channel relay', model: 'D5036D', quantity: 18, unitPrice: 50, total: 900, delivery: 'Delivery in 2 weeks · FCA İstanbul' }],
  };
  const pdf = await buildQuotePdf(input);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(await buildQuotePdf(input), pdf);
  const document = await getDocumentProxy(new Uint8Array(pdf));
  assert.equal(document.numPages, 1);
  const { text } = await extractText(document, { mergePages: true });
  for (const value of ['Çağrı Otomasyon', 'D5036D', '18', '50.00', '900.00 EUR', 'FCA İstanbul']) assert.ok(text.includes(value), value);
  await document.cleanup?.();
});
