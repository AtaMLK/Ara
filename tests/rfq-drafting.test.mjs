import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);

function loadSupplierCode(file, database) {
  const compiled = { exports: {} };
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(code, {
    module: compiled, exports: compiled.exports, URL, process: { env: {} },
    require(name) {
      if (name === 'server-only') return {};
      if (name === '@/lib/supabase/admin') return { createSupabaseAdminClient: () => database };
      if (name.startsWith('@/')) return loadSupplierCode(resolve(root, 'src', name.slice(2) + '.ts'), database);
      if (name.startsWith('.')) return loadSupplierCode(resolve(dirname(file), name + '.ts'), database);
      return require(name);
    },
  });
  return compiled.exports;
}

test('one represented-brand RFQ awaits approval until an admin selects another supplier', async () => {
  const inquiryId = 'inquiry-1';
  const website = 'https://www.aryaautomation.com/';
  const suppliers = [
    { id: 'arya', legal_name: 'Arya Automation', primary_country: 'TÜRKİYE', primary_website_id: 'arya-website' },
    { id: 'gmi', legal_name: 'G.M. International S.p.A.', primary_country: 'Italy' },
  ].map((supplier) => ({ ...supplier, status: 'active', verification_status: 'verified', deleted_at: null, canonical_supplier_id: null, identity_needs_review: false }));
  const candidate = { inquiry_id: inquiryId, requirement_id: 'model-1', status: 'proposed' };
  const assignment = { ...candidate, id: 'arya-assignment', supplier_id: 'arya', proposed_website: website,
    match_evidence: { arya_represented_brand: 'GMI', part_number: 'D5036D' } };
  const rows = {
    inquiries: [{ id: inquiryId, status: 'researching' }],
    requirements: [
      { id: 'model-1', inquiry_id: inquiryId, source_ref: 'item-1', type: 'model_part_number', value: 'D5036D', status: 'confirmed' },
      { id: 'quantity-1', inquiry_id: inquiryId, source_ref: 'item-1', type: 'quantity', value: '18 pcs', status: 'confirmed' },
      { id: 'other-model', inquiry_id: inquiryId, source_ref: 'item-2', type: 'model_part_number', value: 'PSU-42', status: 'confirmed' },
      { id: 'ctc-model', inquiry_id: inquiryId, source_ref: 'item-3', type: 'model_part_number', value: 'CTC-AC105', status: 'confirmed' },
    ],
    suppliers,
    supplier_candidates: [
      { ...candidate, id: 'gmi-option', supplier_id: 'gmi', proposed_name: suppliers[1].legal_name, proposed_website: 'https://gminternational.com', match_evidence: { part_number: 'D5036D' } },
    ],
    supplier_websites: [{ id: 'arya-website', supplier_id: 'arya', url: website, is_primary: true }],
    supplier_emails: suppliers.map(({ id }) => ({ supplier_id: id, email: id + '@example.com', status: 'active', is_primary: true })),
    rfqs: [], rfq_items: [], timeline_events: [],
  };
  const database = { from(table) {
    const filters = [];
    let additions;
    let changes;
    let ignoreConflict = false;
    const query = {
      select() { return this; }, order() { return this; },
      eq(key, value) { filters.push((row) => row[key] === value); return this; },
      is(key, value) { return this.eq(key, value); },
      in(key, values) { filters.push((row) => values.includes(row[key])); return this; },
      insert(value) { additions = Array.isArray(value) ? value : [value]; return this; },
      upsert(value) { ignoreConflict = true; return this.insert(value); },
      update(value) { changes = value; return this; },
      single() { return this.maybeSingle(); },
      maybeSingle() { return this.then(({ data }) => ({ data: data[0] ?? null, error: null })); },
      then(resolveResult) {
        const data = additions
          ? additions.filter(row => !ignoreConflict || !rows[table].some(saved => saved.id === row.id))
          : rows[table].filter((row) => filters.every((check) => check(row)));
        if (additions) rows[table].push(...data);
        if (changes) data.forEach((row) => Object.assign(row, changes));
        const result = table === 'rfqs' && !additions && !changes
          ? data.map(row => ({ ...row, rfq_items: rows.rfq_items.filter(item => item.rfq_id === row.id) })) : data;
        return Promise.resolve({ data: result, error: null }).then(resolveResult);
      },
    };
    return query;
  } };
  const { prepareDefaultAryaRfq, prepareSelectedSupplierRfqs } = loadSupplierCode(resolve(root, 'src/lib/suppliers/rfq-drafts.ts'), database);
  await prepareDefaultAryaRfq(inquiryId);
  assert.equal(rows.rfqs.length, 0);
  rows.supplier_candidates.push(assignment, { ...assignment, id: 'ctc-assignment', requirement_id: 'ctc-model',
    match_evidence: { arya_represented_brand: 'CTC', part_number: 'CTC-AC105' } });
  rows.inquiries[0].status = 'clarification_required';
  await prepareDefaultAryaRfq(inquiryId);
  assert.equal(rows.rfqs.length, 0);
  rows.inquiries[0].status = 'researching';
  await Promise.all([prepareDefaultAryaRfq(inquiryId), prepareDefaultAryaRfq(inquiryId)]);
  await prepareDefaultAryaRfq(inquiryId);
  assert.equal(rows.rfqs.length, 1);
  const [turkey] = rows.rfqs;
  assert.equal(turkey.supplier_id, 'arya');
  assert.equal(turkey.status, 'pending_approval');
  assert.equal(turkey.approval_required, true);
  assert.equal(rows.timeline_events.length, 1);
  assert.match(turkey.subject, /^Teklif talebi — D5036D, CTC-AC105$/i);
  assert.equal(rows.rfq_items.length, 2);
  assert.match(turkey.body, /Aşağıdaki ürünler için fiyat teklifinizi ve tahmini teslim tarihini paylaşabilir misiniz\?/);
  assert.match(turkey.body, /Miktar — 18 adet/);
  assert.doesNotMatch(turkey.body, /MOQ|para birimini|ödeme koşulları/);
  assert.doesNotMatch(turkey.body, /PSU-42/);

  const selection = { inquiryId, candidateIds: ['gmi-option'], includeArya: false };
  await prepareSelectedSupplierRfqs(selection, 'admin-1');
  const abroad = rows.rfqs.find((row) => row.supplier_id === 'gmi');
  assert.equal(abroad.status, 'pending_approval');
  assert.match(abroad.subject, /^Request for quotation — D5036D$/i);
  assert.match(abroad.body, /your quotation and estimated delivery date for the following item\?/);
  assert.match(abroad.body, /Quantity — 18 pcs/);
  assert.doesNotMatch(abroad.body, /MOQ|currency|payment terms/);

  abroad.status = 'draft';
  abroad.body = 'Existing edited email';
  await prepareDefaultAryaRfq(inquiryId);
  assert.equal(abroad.status, 'draft');
  await prepareSelectedSupplierRfqs(selection, 'admin-1');
  assert.equal(rows.rfqs.length, 2);
  assert.equal(abroad.status, 'pending_approval');
  assert.equal(abroad.body, 'Existing edited email');

  turkey.status = 'cancelled';
  await prepareDefaultAryaRfq(inquiryId);
  assert.equal(rows.rfqs.length, 2);
  assert.equal(turkey.status, 'cancelled');
});

test('a confirmed part number and quantity identify a single item in the supplier email', () => {
  const { renderSupplierRfq } = loadSupplierCode(resolve(root, 'src/lib/suppliers/rfq-message.ts'));
  const item = {
    brand: 'GMI', model: 'D5036D', product: 'Anahtar/yakınlık dedektörü',
    quantity: '18 pcs', specifications: ['SIL 2', 'DIN ray montajı'],
  };
  const turkish = renderSupplierRfq('Arya Automation', 'Türkiye', [item]);
  assert.match(turkish.body, /Aşağıdaki ürün için fiyat teklifinizi ve tahmini teslim tarihini paylaşabilir misiniz\?/);
  assert.match(turkish.body, /GMI — D5036D\n  Miktar — 18 adet/);
  assert.doesNotMatch(turkish.body, /Anahtar\/yakınlık dedektörü|SIL 2|DIN ray montajı/);

  const withoutModel = renderSupplierRfq('Arya Automation', 'Türkiye', [{ ...item, model: undefined }]);
  assert.match(withoutModel.body, /Anahtar\/yakınlık dedektörü/);
  assert.match(withoutModel.body, /SIL 2\n  DIN ray montajı/);
});

test('exact catalog evidence reuses the unambiguous registered supplier on its own domain', () => {
  const { registeredSupplierForExactModel, supplierWebsiteForEvidence } = loadSupplierCode(resolve(root, 'src/lib/suppliers/product-evidence.ts'));
  const suppliers = [
    { id: 'gmi', website: 'https://gminternational.com/' },
    { id: 'acme', website: 'https://acme.example/' },
  ];
  assert.equal(registeredSupplierForExactModel('https://it.gminternational.com/?IDProdotto=D5036D', 'D5036D', ['D5036D'], suppliers)?.id, 'gmi');
  assert.equal(registeredSupplierForExactModel('https://www.acme.example/catalog/CX100', 'CX100', ['CX100'], suppliers)?.id, 'acme');
  assert.equal(registeredSupplierForExactModel('https://gmi.it/en/', 'GMI D5036D', ['D5036D'], suppliers), undefined);
  assert.equal(registeredSupplierForExactModel('https://gminternational.com/?IDProdotto=D5036S', 'D5036S', ['D5036D'], suppliers), undefined);
  assert.equal(registeredSupplierForExactModel('https://gminternational.com/?IDProdotto=D5036D', 'D5036D', ['D5036D'], [...suppliers, { ...suppliers[0], id: 'branch' }]), undefined);
  assert.equal(supplierWebsiteForEvidence(new URL('https://www.anvex-shop.com/d5036d'), 'https://gminternational.com/'), undefined);
  assert.equal(supplierWebsiteForEvidence(new URL('https://www.anvex-shop.com/d5036d'), 'https://anvex-shop.com/'), 'https://anvex-shop.com/');
});

test('a country requires first-party headquarters evidence with the exact address excerpt', () => {
  const { corroboratedHeadquarters } = loadSupplierCode(resolve(root, 'src/lib/suppliers/product-evidence.ts'));
  const website = 'https://acme.example/';
  const sourceUrl = 'https://acme.example/contact';
  const excerpt = 'Global Headquarters Acme Controls, 10 Example Road, France';
  const fullFinding = `${excerpt} Offices: Acme India Private Limited, Mumbai, India`;
  const evidence = [{ sourceUrl, finding: fullFinding }];
  assert.equal(corroboratedHeadquarters({ country: 'France', sourceUrl, excerpt }, website, evidence)?.country, 'France');
  assert.equal(corroboratedHeadquarters({ country: 'India', sourceUrl, excerpt: 'Acme India Private Limited, Mumbai, India' }, website, evidence), undefined);
  assert.equal(corroboratedHeadquarters({ country: 'India', sourceUrl, excerpt: fullFinding }, website, evidence), undefined);
  assert.equal(corroboratedHeadquarters({ country: 'France', sourceUrl: 'https://directory.example/acme', excerpt }, website, [{ sourceUrl: 'https://directory.example/acme', finding: excerpt }]), undefined);
  assert.equal(corroboratedHeadquarters({ country: 'Italy', sourceUrl, excerpt: 'Global Headquarters Acme Controls, Via Example, Italy' }, website, evidence), undefined);
});
