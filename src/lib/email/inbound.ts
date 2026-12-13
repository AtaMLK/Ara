import 'server-only';

import crypto from 'node:crypto';
import { stableId } from '@/lib/data/stable-id';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { ToolError } from '@/lib/errors';
import {
  applyCustomerClarificationAnswer,
  cleanEmailReply,
  extractEmailAddress as extractCustomerEmail,
  findCustomerClarificationForEmail,
} from '@/lib/ai/clarification-replies';
import { findSupplierRFQForEmail } from '@/lib/ai/supplier-email-matching';
import { queueSupplierQuoteExtraction } from '@/lib/ai/workflow';
import { parseInquiryFile } from '@/lib/ai/document-processor';

export type InboundEmailAttachment = {
  fileName: string;
  mimeType: string;
  size: number;
  content: Buffer;
  contentId?: string | null;
};

export type InboundEmail = {
  providerMessageId: string;
  messageId?: string | null;
  inReplyTo?: string;
  references?: string[];
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string | null;
  html?: string | null;
  receivedAt?: string | null;
  attachments?: InboundEmailAttachment[];
  provider: string;
};

function safeStorageName(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
}

async function storeSupplierAttachments(
  inquiryId: string,
  responseId: string,
  attachments: InboundEmailAttachment[],
) {
  if (!attachments.length) return [];

  const supabase = createSupabaseAdminClient();
  const stored: Array<Record<string, unknown>> = [];

  for (const [index, attachment] of attachments.entries()) {
    const fileName = safeStorageName(attachment.fileName || 'attachment');
    const checksum = crypto.createHash('sha256').update(attachment.content).digest('hex').slice(0, 24);
    const storagePath = `${inquiryId}/supplier-responses/${responseId}/${index}-${checksum}-${fileName}`;

    const { error: uploadError } = await supabase.storage
      .from('supplier-email-attachments')
      .upload(storagePath, attachment.content, {
        contentType: attachment.mimeType || 'application/octet-stream',
        upsert: true,
      });

    if (uploadError) {
      throw new ToolError('CONFLICT', `Could not store supplier attachment ${attachment.fileName}: ${uploadError.message}`);
    }

    let extractedText = '';
    let qualityFlags: string[] = [];
    const supported =
      attachment.mimeType === 'application/pdf' ||
      attachment.mimeType.includes('spreadsheet') ||
      attachment.mimeType === 'application/vnd.ms-excel' ||
      attachment.mimeType === 'text/csv' ||
      attachment.mimeType.startsWith('image/') ||
      /\.(pdf|xlsx?|csv)$/i.test(attachment.fileName);

    if (supported) {
      try {
        const parsed = await parseInquiryFile(
          new Uint8Array(attachment.content),
          attachment.mimeType || 'application/octet-stream',
          attachment.fileName,
        );
        extractedText = parsed.extractedText;
        qualityFlags = parsed.qualityFlags;
      } catch (error) {
        qualityFlags = [
          'ATTACHMENT_PARSE_FAILED',
          error instanceof Error ? error.message.slice(0, 300) : 'Unknown attachment parsing error',
        ];
      }
    } else {
      qualityFlags = ['UNSUPPORTED_ATTACHMENT_TYPE'];
    }

    stored.push({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      storagePath,
      contentId: attachment.contentId ?? null,
      extractedText,
      qualityFlags,
    });
  }

  return stored;
}

type SupplierReply = { id: string; inquiry_id: string; supplier_id: string; rfq_id: string };

async function finishSupplierReply(email: InboundEmail, communication: SupplierReply) {
  const supabase = createSupabaseAdminClient();
  const { inquiry_id: inquiryId, supplier_id: supplierId, rfq_id: rfqId } = communication;
  const previous = await supabase.from('supplier_responses').select('id,status,attachments')
    .eq('communication_id', communication.id).limit(1).maybeSingle();
  if (previous.error) throw new ToolError('TRANSIENT', previous.error.message);

  let response = previous.data;
  if (!response) {
    const attachments = await storeSupplierAttachments(inquiryId, communication.id, email.attachments ?? []);
    const written = await supabase.from('supplier_responses').upsert({
      id: communication.id, communication_id: communication.id, supplier_id: supplierId, inquiry_id: inquiryId,
      status: 'received', attachments,
      raw_extraction: {
        source: 'supplier_email',
        subject: email.subject,
        body: cleanEmailReply(email.text, email.html) || email.text || '',
        metadata: { provider: email.provider, message_id: email.messageId ?? null },
        extraction_policy: 'explicit_values_only',
      },
    }, { onConflict: 'id', ignoreDuplicates: true }).select('id,status,attachments').maybeSingle();
    if (written.error) throw new ToolError('TRANSIENT', written.error.message);
    response = written.data;
    if (!response) {
      const concurrent = await supabase.from('supplier_responses').select('id,status,attachments').eq('id', communication.id).single();
      if (concurrent.error || !concurrent.data) throw new ToolError('TRANSIENT', 'Supplier reply could not be loaded');
      response = concurrent.data;
    } else {
      await supabase.from('timeline_events').insert({
        inquiry_id: inquiryId, event_type: 'supplier_email_received', visibility: 'admin', actor_type: 'system',
        metadata: { communication_id: communication.id, supplier_id: supplierId, rfq_id: rfqId, attachment_count: attachments.length },
      });
    }
  }

  const [admins, supplier] = await Promise.all([
    supabase.from('profiles').select('user_id').eq('role', 'admin').eq('status', 'active'),
    supabase.from('suppliers').select('legal_name').eq('id', supplierId).maybeSingle(),
  ]);
  if (admins.error) throw new ToolError('TRANSIENT', admins.error.message);
  if (admins.data?.length) {
    const responseId = response.id;
    const notices = await supabase.from('notifications').upsert(admins.data.map((admin) => ({
      id: stableId('supplier-response-notice', responseId, admin.user_id),
      user_id: admin.user_id, category: 'email', title: 'Supplier reply received',
      message: supplier.data?.legal_name || 'Supplier',
      record_type: 'supplier_response', record_id: responseId,
      action_url: `/inquiries/${inquiryId}#supplier-reply-${responseId}`,
    })), { onConflict: 'id', ignoreDuplicates: true });
    if (notices.error) throw new ToolError('TRANSIENT', notices.error.message);
  }

  if (['received', 'processing'].includes(response.status)) await queueSupplierQuoteExtraction(inquiryId);
  return {
    ok: true, duplicate: !!previous.data, matched: true, type: 'supplier_rfq_reply' as const, inquiryId, rfqId,
    communicationId: communication.id, supplierResponseId: response.id,
    attachmentCount: Array.isArray(response.attachments) ? response.attachments.length : 0,
  };
}

export async function processInboundEmail(email: InboundEmail) {
  const supabase = createSupabaseAdminClient();

  const { data: existing, error: lookupError } = await supabase
    .from('communications')
    .select('id,direction,inquiry_id,supplier_id,rfq_id')
    .eq('provider_message_id', email.providerMessageId)
    .maybeSingle();

  if (lookupError) throw new ToolError('TRANSIENT', lookupError.message);
  if (existing) {
    if (existing.direction === 'incoming' && existing.inquiry_id && existing.supplier_id && existing.rfq_id) {
      return finishSupplierReply(email, { id: existing.id, inquiry_id: existing.inquiry_id, supplier_id: existing.supplier_id, rfq_id: existing.rfq_id });
    }
    return { ok: true, duplicate: true };
  }

  const subject = email.subject.trim();
  const body = email.text ?? cleanEmailReply(undefined, email.html);

  const customerMatch = await findCustomerClarificationForEmail({
    sender: email.from,
    subject,
  });

  if (customerMatch.matched) {
    const { data: communication, error } = await supabase.from('communications').insert({
      inquiry_id: customerMatch.inquiryId,
      customer_id: customerMatch.customer.id,
      direction: 'incoming',
      channel: 'email',
      provider_message_id: email.providerMessageId,
      thread_id: email.messageId ?? null,
      subject,
      body,
      received_at: email.receivedAt ?? new Date().toISOString(),
      metadata: {
        provider: email.provider,
        message_id: email.messageId ?? null,
        from: extractCustomerEmail(email.from),
        type: 'customer_clarification_reply',
      },
    }).select('id').single();

    if (error || !communication) throw new ToolError('CONFLICT', error?.message ?? 'Could not store customer email');

    const answer = cleanEmailReply(email.text, email.html);
    if (!answer) {
      await supabase.from('ai_alerts').insert({
        inquiry_id: customerMatch.inquiryId,
        record_type: 'communication',
        record_id: communication.id,
        agent_id: 'email_response',
        alert_type: 'EMPTY_CUSTOMER_EMAIL_REPLY',
        message: 'Customer email reply contained no usable answer text.',
        priority: 'normal',
      });
      return { ok: true, matched: true, answered: false };
    }

    await applyCustomerClarificationAnswer({
      inquiryId: customerMatch.inquiryId,
      clarificationId: customerMatch.clarification.id,
      answer,
      customerUserId: customerMatch.customer.user_id,
      communicationId: communication.id,
    });

    return { ok: true, matched: true, type: 'customer_clarification' as const, answered: true };
  }

  const supplierMatch = await findSupplierRFQForEmail({ sender: email.from, subject, inReplyTo: email.inReplyTo, references: email.references });
  if (!supplierMatch.matched) {
    const { data: communication, error } = await supabase.from('communications').insert({
      direction: 'incoming',
      channel: 'email',
      provider_message_id: email.providerMessageId,
      thread_id: email.messageId ?? null,
      subject,
      body,
      received_at: email.receivedAt ?? new Date().toISOString(),
      metadata: {
        provider: email.provider,
        message_id: email.messageId ?? null,
        from: extractCustomerEmail(email.from),
        type: 'unmatched_incoming_email',
      },
    }).select('id').single();

    if (error || !communication) throw new ToolError('CONFLICT', error?.message ?? 'Could not store incoming email');

    await supabase.from('unmatched_emails').insert({
      communication_id: communication.id,
      reason: 'Incoming email could not be safely matched to a customer clarification or supplier RFQ: ' + supplierMatch.reason,
    });

    await supabase.from('ai_alerts').insert({
      agent_id: 'email_response',
      alert_type: 'UNMATCHED_INCOMING_EMAIL',
      message: `Incoming email from ${extractCustomerEmail(email.from)} could not be uniquely matched to a customer clarification or supplier RFQ.`,
      priority: 'normal',
    });

    return { ok: true, matched: false, reason: supplierMatch.reason };
  }

  const { data: communication, error: communicationError } = await supabase.from('communications').insert({
    inquiry_id: supplierMatch.inquiryId,
    supplier_id: supplierMatch.supplierId,
    rfq_id: supplierMatch.rfq.id,
    direction: 'incoming',
    channel: 'email',
    provider_message_id: email.providerMessageId,
    thread_id: email.messageId ?? null,
    subject,
    body,
    received_at: email.receivedAt ?? new Date().toISOString(),
    metadata: {
      provider: email.provider,
      message_id: email.messageId ?? null,
      from: extractCustomerEmail(email.from),
      type: 'supplier_rfq_reply',
      in_reply_to: email.inReplyTo ?? null,
      references: email.references ?? [],
      attachment_count: email.attachments?.length ?? 0,
    },
  }).select('id').single();

  if (communicationError || !communication) {
    if (communicationError?.code === '23505') {
      // A concurrent poll stored the communication. Resume the remaining work.
      const concurrent = await supabase.from('communications').select('id,inquiry_id,supplier_id,rfq_id')
        .eq('provider_message_id', email.providerMessageId).eq('direction', 'incoming').maybeSingle();
      const row = concurrent.data;
      if (row?.inquiry_id && row.supplier_id && row.rfq_id) {
        return finishSupplierReply(email, { id: row.id, inquiry_id: row.inquiry_id, supplier_id: row.supplier_id, rfq_id: row.rfq_id });
      }
    }
    throw new ToolError('CONFLICT', communicationError?.message ?? 'Could not store supplier email');
  }

  return finishSupplierReply(email, {
    id: communication.id, inquiry_id: supplierMatch.inquiryId, supplier_id: supplierMatch.supplierId, rfq_id: supplierMatch.rfq.id,
  });
}
