import 'server-only';

import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { ToolError } from '@/lib/errors';

function extractEmailAddress(value: string) {
  const match = value.match(/<([^>]+)>/);
  return (match?.[1] ?? value).trim().toLowerCase();
}

function normalizeSubject(value: string) {
  return value.trim().replace(/^(?:(?:re|fw|fwd|yanıt|ilet)\s*:\s*)+/i, '').trim().toLowerCase();
}

export async function findSupplierRFQForEmail(input: { sender: string; subject: string; inReplyTo?: string; references?: string[] }) {
  const supabase = createSupabaseAdminClient();
  const senderEmail = extractEmailAddress(input.sender);
  const subject = normalizeSubject(input.subject);
  if (!senderEmail) return { matched: false as const, reason: 'supplier_not_found' as const };

  const address = senderEmail.replace(/[\\%_*]/g, '\\$&');
  const [emails, contacts] = await Promise.all([
    supabase.from('supplier_emails').select('supplier_id,email').ilike('email', address).eq('status', 'active'),
    supabase.from('supplier_contacts').select('supplier_id,email').ilike('email', address).eq('status', 'active'),
  ]);
  if (emails.error || contacts.error) throw new ToolError('TRANSIENT', 'Supplier email addresses could not be checked');

  const supplierIds = [...new Set([...(emails.data ?? []), ...(contacts.data ?? [])]
    .filter((row) => row.email?.toLowerCase() === senderEmail).map((row) => row.supplier_id))];

  const replyIds = [...new Set([input.inReplyTo, ...(input.references ?? []).slice(-25)]
    .flatMap((value) => value?.match(/<?[^<>\s,()"\\]{1,250}@[^<>\s,()"\\]{1,250}>?/g) ?? [])
    .flatMap((value) => { const bare = value.replace(/[<>]/g, ''); return [bare, '<' + bare + '>']; }))];

  if (replyIds.length) {
    const thread = (column: 'provider_message_id' | 'thread_id') => supabase.from('communications')
      .select('rfq_id').eq('direction', 'outgoing').eq('channel', 'email').not('rfq_id', 'is', null).in(column, replyIds);
    const [messages, threads] = await Promise.all([thread('provider_message_id'), thread('thread_id')]);
    if (messages.error || threads.error) throw new ToolError('TRANSIENT', 'The RFQ email thread could not be loaded');
    const rfqIds = [...new Set([...(messages.data ?? []), ...(threads.data ?? [])].map((row) => row.rfq_id))];
    if (rfqIds.length) {
      const { data: rfqs, error } = await supabase.from('rfqs').select('id,inquiry_id,supplier_id,subject,status,recipient_email')
        .in('id', rfqIds).in('status', ['sent', 'completed']);
      if (error) throw new ToolError('TRANSIENT', 'The RFQ linked to this reply could not be loaded');
      const matched = (rfqs ?? []).filter((rfq) => supplierIds.includes(rfq.supplier_id) || rfq.recipient_email?.toLowerCase() === senderEmail);
      if (matched.length === 1) {
        const rfq = matched[0];
        return { matched: true as const, supplierId: rfq.supplier_id, inquiryId: rfq.inquiry_id, rfq };
      }
      return { matched: false as const, reason: matched.length > 1 ? 'multiple_rfq_threads' : 'rfq_thread_sender_not_confirmed' };
    }
  }

  if (supplierIds.length !== 1) {
    return {
      matched: false as const,
      reason: supplierIds.length === 0 ? 'supplier_not_found' as const : 'multiple_supplier_identities' as const,
    };
  }

  const supplierId = supplierIds[0];

  const { data: rfqs, error: rfqsError } = await supabase
    .from('rfqs')
    .select('id,inquiry_id,supplier_id,subject,status')
    .eq('supplier_id', supplierId)
    .in('status', ['sent','completed'])
    .order('created_at', { ascending: false })
    .limit(50);
  if (rfqsError) throw new ToolError('TRANSIENT', 'The supplier RFQs could not be loaded');

  const tokenMatch = input.subject.match(/\bARAT-[A-Z0-9]{8,16}\b/i);
  if (tokenMatch) {
    const token = tokenMatch[0].toLowerCase();
    const tokenMatches = (rfqs ?? []).filter((rfq) => normalizeSubject(rfq.subject ?? '').includes(token));
    if (tokenMatches.length === 1) {
      const rfq = tokenMatches[0];
      return { matched: true as const, supplierId, inquiryId: rfq.inquiry_id, rfq };
    }
    if (tokenMatches.length > 1) {
      return { matched: false as const, reason: 'multiple_rfq_token_matches' as const };
    }
  }

  const matches = (rfqs ?? []).filter((rfq) => normalizeSubject(rfq.subject ?? '') === subject);

  if (matches.length !== 1) {
    return {
      matched: false as const,
      reason: matches.length === 0 ? 'no_unique_rfq_subject_match' as const : 'multiple_rfq_subject_matches' as const,
    };
  }

  const rfq = matches[0];
  return { matched: true as const, supplierId, inquiryId: rfq.inquiry_id, rfq };
}

export { extractEmailAddress };
