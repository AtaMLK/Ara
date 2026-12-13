import 'server-only';

import { stableId } from '@/lib/data/stable-id';
import { ToolError } from '@/lib/errors';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { findAryaSupplier } from './arya';
import { confirmedSourcingItems } from './sourcing';
import { supplierEvidenceMatchesItem } from './product-evidence';

type Item = ReturnType<typeof confirmedSourcingItems>[number];

export async function prepareSelectedSupplierRfqs(
  input: { inquiryId: string; candidateIds: string[]; includeArya: boolean },
  adminId: string,
) {
  const supabase = createSupabaseAdminClient();
  const { inquiryId, includeArya } = input;
  const candidateIds = [...new Set(input.candidateIds)];
  const [inquiry, requirements, candidates, arya] = await Promise.all([
    supabase.from('inquiries').select('status').eq('id', inquiryId).single(),
    supabase.from('requirements').select('id,type,value,source_ref').eq('inquiry_id', inquiryId)
      .eq('status', 'confirmed').order('created_at'),
    candidateIds.length ? supabase.from('supplier_candidates').select('id,supplier_id,requirement_id,proposed_name,proposed_website,match_evidence,verification_evidence')
      .eq('inquiry_id', inquiryId).in('id', candidateIds).in('status', ['proposed', 'finalized']) : { data: [], error: null },
    includeArya ? findAryaSupplier(supabase) : null,
  ]);
  if (inquiry.error || !inquiry.data) throw new ToolError('NOT_FOUND', 'Inquiry not found');
  if (inquiry.data.status === 'clarification_required') throw new ToolError('CONFLICT', 'Customer clarification is still required');
  if (requirements.error || candidates.error) throw new ToolError('TRANSIENT', 'Could not load inquiry products or suppliers');
  if (candidates.data?.length !== candidateIds.length) throw new ToolError('CONFLICT', 'Supplier selection changed. Refresh and try again.');

  const items = confirmedSourcingItems(requirements.data ?? []);
  if (!items.length) throw new ToolError('VALIDATION', 'There are no confirmed products for an RFQ');
  const bySupplier = new Map<string, Set<Item>>();
  const issues: Array<{ name: string; reason: 'product' | 'identity' | 'email' | 'draft' }> = [];

  for (const candidate of candidates.data ?? []) {
    const item = candidate.requirement_id
      ? items.find((entry) => entry.requirementIds.includes(candidate.requirement_id!))
      : items.length === 1 ? items[0] : undefined;
    if (!candidate.supplier_id || !item || !supplierEvidenceMatchesItem(candidate, item)) {
      issues.push({ name: candidate.proposed_name, reason: !candidate.supplier_id ? 'identity' : 'product' });
      continue;
    }
    const selection = bySupplier.get(candidate.supplier_id) ?? new Set<Item>();
    selection.add(item);
    bySupplier.set(candidate.supplier_id, selection);
  }
  if (arya) bySupplier.set(arya.id, new Set(items));
  else if (includeArya) issues.push({ name: 'Arya Automation', reason: 'identity' });

  const rfqIds: string[] = [];
  if (!bySupplier.size) return { rfqIds, issues };
  const supplierIds = [...bySupplier.keys()];
  const [suppliers, emails, existing] = await Promise.all([
    supabase.from('suppliers').select('id,legal_name,status,deleted_at,canonical_supplier_id,identity_needs_review').in('id', supplierIds),
    supabase.from('supplier_emails').select('supplier_id,email').eq('status', 'active').eq('is_primary', true).in('supplier_id', supplierIds),
    supabase.from('rfqs').select('id,supplier_id,status,rfq_items(requirement_id,requested_quantity,requested_data)').eq('inquiry_id', inquiryId)
      .in('supplier_id', supplierIds).order('created_at', { ascending: false }),
  ]);
  if (suppliers.error || emails.error || existing.error) throw new ToolError('TRANSIENT', 'Could not load supplier contacts or RFQs');

  for (const [supplierId, selected] of bySupplier) {
    const supplier = suppliers.data?.find((entry) => entry.id === supplierId);
    const name = supplier?.legal_name || 'Supplier';
    if (!supplier || supplier.status !== 'active' || supplier.deleted_at || supplier.canonical_supplier_id || supplier.identity_needs_review) {
      issues.push({ name, reason: 'identity' });
      continue;
    }
    const selection = items.filter((item) => selected.has(item));
    const previous = (existing.data ?? []).filter((entry) => entry.supplier_id === supplierId);
    const lastCancelled = previous.find((entry) => entry.status === 'cancelled')?.id ?? '';
    const id = stableId('rfq', inquiryId, supplierId, lastCancelled, ...selection.map((item) => JSON.stringify(item)).sort());
    const prior = previous.find((entry) => entry.status !== 'cancelled' && (entry.id === id ||
      selection.every((item) => {
        const records = entry.rfq_items.filter((row) => item.requirementIds.includes(row.requirement_id));
        const model = records.find((row) => row.requested_data?.model)?.requested_data.model
          ?? records.find((row) => row.requested_data?.type === 'model_part_number')?.requested_data.value;
        const quantity = records.find((row) => row.requested_data?.quantity)?.requested_data.quantity
          ?? records.find((row) => row.requested_data?.type === 'quantity')?.requested_data.value;
        return records.length > 0 && (model ?? '') === (item.model ?? '') && (quantity ?? '') === (item.quantity ?? '');
      }) && entry.rfq_items.every((row) => selection.some((item) => item.requirementIds.includes(row.requirement_id)))));
    if (prior && prior.status !== 'draft') {
      rfqIds.push(prior.id);
      continue;
    }

    const address = emails.data?.find((entry) => entry.supplier_id === supplierId)?.email;
    if (!address) {
      issues.push({ name, reason: 'email' });
      continue;
    }
    const modelList = selection.map((item) => item.model || item.product).join(', ').replace(/[\r\n]+/g, ' ');
    const subject = modelList ? `Request for quotation — ${modelList.slice(0, 150)}` : 'Request for quotation';
    const body = [
      `Dear ${name} team,`, '', 'Could you please quote the following items?', '',
      ...selection.map((item) => ['• ' + [item.brand, item.model, item.product].filter(Boolean).join(' '),
        item.quantity && `  Quantity: ${item.quantity}`, ...item.specifications.map((spec) => '  ' + spec)].filter(Boolean).join('\n')),
      '', 'Please include unit price, currency, stock or lead time, delivery terms, payment terms, and quotation validity.',
      '', 'Kind regards,', 'Purchase Department',
    ].join('\n');
    const rfqId = prior?.id ?? id;
    const { data: draft, error: draftError } = await supabase.from('rfqs').upsert({
      id: rfqId, inquiry_id: inquiryId, supplier_id: supplierId, status: 'draft', subject, body,
      recipient_email: address, sender_email: process.env.PURCHASE_DEP_EMAIL || process.env.EMAIL_FROM || null,
      approval_required: true,
    }, { onConflict: 'id', ignoreDuplicates: true }).select('id').maybeSingle();
    if (draftError) {
      issues.push({ name, reason: 'draft' });
      continue;
    }

    if (!prior || prior.id === id) {
      const attached = await supabase.from('rfq_items').upsert(selection.map((item) => ({
        id: stableId('rfq-item', rfqId, item.requirementId), rfq_id: rfqId, requirement_id: item.requirementId,
        requested_quantity: item.numericQuantity,
        requested_data: { product: item.product, model: item.model, brand: item.brand, quantity: item.quantity, specifications: item.specifications },
      })), { onConflict: 'id', ignoreDuplicates: true });
      if (attached.error) {
        issues.push({ name, reason: 'draft' });
        continue;
      }
    }

    const pending = await supabase.from('rfqs').update({ status: 'pending_approval' })
      .eq('id', rfqId).eq('status', 'draft').select('id').maybeSingle();
    if (pending.error) {
      issues.push({ name, reason: 'draft' });
      continue;
    }
    rfqIds.push(rfqId);

    const chosenCandidates = (candidates.data ?? []).filter((entry) => entry.supplier_id === supplierId).map((entry) => entry.id);
    if (chosenCandidates.length) await supabase.from('supplier_candidates').update({ status: 'finalized' })
      .eq('inquiry_id', inquiryId).eq('status', 'proposed').in('id', chosenCandidates);
    if (draft || pending.data) await supabase.from('timeline_events').insert({
      inquiry_id: inquiryId, event_type: 'rfq_draft_created', visibility: 'admin', actor_type: 'admin',
      actor_user_id: adminId, metadata: { rfq_id: rfqId, supplier_id: supplierId, candidate_ids: chosenCandidates },
    });
  }
  return { rfqIds, issues };
}
