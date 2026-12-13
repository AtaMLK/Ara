'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { supplierNameIssue } from '@/lib/suppliers/identity';
import { optionalIsoDate } from '@/lib/validation';
import { requireAdmin, requireCustomerAccess, requireCustomerInquiryAccess, requireSendableSupplier } from '@/lib/ai/guards';
import { ToolError } from '@/lib/errors';
import { continueInquiryWorkflow, processQueuedWorkflow, startInquiryWorkflow } from '@/lib/ai/workflow';
import { getEmailProvider } from '@/lib/email/provider';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { applyCustomerClarificationAnswer } from '@/lib/ai/clarification-replies';
import { prepareSelectedSupplierRfqs } from '@/lib/suppliers/rfq-drafts';
import { buildQuotePdf } from '@/lib/quotes/quote-pdf';
import { quoteDisplayReference } from '@/lib/ui/display-text';

const idSchema = z.string().uuid();

function fail(error: unknown): never {
  if (error instanceof ToolError) throw new Error(error.message);
  if (error instanceof z.ZodError) throw new Error('Invalid input');
  throw error instanceof Error ? error : new Error('Action failed');
}

export async function createCustomerInquiryAction(input: {
  title?: string;
  description?: string;
  originalCustomerText: string;
  priority?: 'normal' | 'urgent';
  files?: File[];
}) {
  try {
    const parsed = z.object({
      title: z.string().trim().max(200).optional(),
      description: z.string().trim().max(5000).optional(),
      originalCustomerText: z.string().trim().min(1).max(20000),
      priority: z.enum(['normal', 'urgent']).default('normal'),
      files: z.array(z.instanceof(File)).max(10).default([]),
    }).parse(input);

    const { supabase, user, customer } = await requireCustomerAccess();
    const adminSupabase = createSupabaseAdminClient();
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const title = parsed.title || 'New procurement request';

    let inquiry: { id: string; reference: string } | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const reference = `${customer.customer_code}-${date}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      const { data, error } = await supabase.from('inquiries').insert({
        customer_id: customer.id,
        reference,
        title,
        description: parsed.description || null,
        status: 'processing',
        priority: parsed.priority,
        original_customer_text: parsed.originalCustomerText,
      }).select('id,reference').single();
      if (data) { inquiry = data; break; }
      if (attempt === 2) throw new ToolError('CONFLICT', error?.message ?? 'Inquiry creation failed');
    }

    if (!inquiry) throw new ToolError('CONFLICT', 'Inquiry creation failed');

    const { data: admins, error: adminLookupError } = await adminSupabase
      .from('profiles').select('user_id').eq('role', 'admin').eq('status', 'active');
    if (adminLookupError) console.error('Could not load recipients for new inquiry', inquiry.id, adminLookupError.code);
    if (admins?.length) {
      const { error: notificationError } = await adminSupabase.from('notifications').insert(
        admins.map((admin) => ({
          user_id: admin.user_id,
          category: 'task',
          priority: parsed.priority,
          title: 'New customer inquiry',
          message: `${inquiry.reference} · ${title}`,
          record_type: 'inquiry',
          record_id: inquiry.id,
          action_url: `/inquiries/${inquiry.id}`,
        })),
      );
      if (notificationError) console.error('Could not notify admins of new inquiry', inquiry.id, notificationError.code);
    }

    await adminSupabase.from('timeline_events').insert({
      inquiry_id: inquiry.id,
      event_type: 'customer_inquiry_created',
      visibility: 'customer',
      actor_type: 'customer',
      actor_user_id: user.id,
      metadata: { reference: inquiry.reference },
    });

    if (parsed.files.length) {
      await uploadInquiryFilesAction({ inquiryId: inquiry.id, files: parsed.files });
    }

    try {
      await startInquiryWorkflow(inquiry.id);
    } catch (workflowError) {
      const message = workflowError instanceof Error ? workflowError.message : 'Workflow start failed';

      await createSupabaseAdminClient().from('timeline_events').insert({
        inquiry_id: inquiry.id,
        event_type: 'workflow_start_failed',
        visibility: 'admin',
        actor_type: 'system',
        metadata: { message },
      });

      await createSupabaseAdminClient().from('ai_alerts').insert({
        inquiry_id: inquiry.id,
        agent_id: 'orchestrator',
        alert_type: 'WORKFLOW_START_FAILED',
        message: `Automatic workflow start failed: ${message}. Admin action is required.`,
        priority: 'urgent',
      });
    }

    revalidatePath('/customer');
    revalidatePath(`/customer/inquiries/${inquiry.id}`);
    revalidatePath('/inquiries');
    return { ok: true, inquiryId: inquiry.id, reference: inquiry.reference };
  } catch (error) {
    fail(error);
  }
}

const INQUIRY_FILE_LIMIT = 10 * 1024 * 1024;
const INQUIRY_TOTAL_FILE_LIMIT = 25 * 1024 * 1024;
const ALLOWED_INQUIRY_FILES = new Map([
  ['application/pdf', 'pdf'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'excel'],
  ['application/vnd.ms-excel', 'excel'],
  ['text/csv', 'excel'],
  ['image/png', 'image'],
  ['image/jpeg', 'image'],
  ['image/webp', 'image'],
]);

export async function uploadInquiryFilesAction(input: {
  inquiryId: string;
  files: File[];
}) {
  try {
    const parsed = z.object({
      inquiryId: idSchema,
      files: z.array(z.instanceof(File)).min(1).max(10),
    }).parse(input);

    const { supabase, user } = await requireCustomerInquiryAccess(parsed.inquiryId);
    const { data: inquiry } = await supabase
      .from('inquiries')
      .select('id,reference')
      .eq('id', parsed.inquiryId)
      .single();

    if (!inquiry) throw new ToolError('NOT_FOUND', 'Inquiry not found');

    const totalSize = parsed.files.reduce((sum, file) => sum + file.size, 0);
    if (totalSize > INQUIRY_TOTAL_FILE_LIMIT) throw new ToolError('VALIDATION', 'Total attachment size must not exceed 25 MB');

    const uploaded: Array<{ id: string; name: string }> = [];

    for (const file of parsed.files) {
      const category = ALLOWED_INQUIRY_FILES.get(file.type);
      if (!category) throw new ToolError('VALIDATION', `Unsupported file type: ${file.name}`);
      if (file.size <= 0 || file.size > INQUIRY_FILE_LIMIT) {
        throw new ToolError('VALIDATION', `File must be between 1 byte and 10 MB: ${file.name}`);
      }

      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
      const storagePath = `${inquiry.id}/${crypto.randomUUID()}-${safeName}`;
      const bytes = new Uint8Array(await file.arrayBuffer());

      const { error: uploadError } = await supabase.storage
        .from('inquiry-files')
        .upload(storagePath, bytes, {
          contentType: file.type,
          upsert: false,
        });

      if (uploadError) throw new ToolError('CONFLICT', `File upload failed: ${file.name}`);

      const { data: row, error: rowError } = await supabase
        .from('inquiry_files')
        .insert({
          inquiry_id: inquiry.id,
          storage_path: storagePath,
          original_name: file.name,
          mime_type: file.type,
          file_size: file.size,
          status: 'uploaded',
          uploaded_by: user.id,
          metadata: { category },
        })
        .select('id,original_name')
        .single();

      if (rowError || !row) {
        await supabase.storage.from('inquiry-files').remove([storagePath]);
        throw new ToolError('CONFLICT', `Could not register file: ${file.name}`);
      }

      const adminSupabase = createSupabaseAdminClient();
      const { error: processingError } = await adminSupabase
        .from('document_processing')
        .insert({
          file_id: row.id,
          processor: 'document_agent',
          status: 'processing',
          attempt_count: 0,
        });

      if (processingError) {
        await supabase.storage.from('inquiry-files').remove([storagePath]);
        await supabase.from('inquiry_files').delete().eq('id', row.id);
        throw new ToolError('CONFLICT', `Could not queue document processing: ${file.name}`);
      }

      await supabase.from('inquiry_files')
        .update({ status: 'processing' })
        .eq('id', row.id);

      await adminSupabase.from('timeline_events').insert({
        inquiry_id: inquiry.id,
        event_type: 'customer_file_uploaded',
        visibility: 'customer',
        actor_type: 'customer',
        actor_user_id: user.id,
        metadata: { file_id: row.id, file_name: file.name, category },
      });

      uploaded.push({ id: row.id, name: row.original_name });
    }

    revalidatePath(`/customer/inquiries/${inquiry.id}`);
    revalidatePath('/inquiries');
    return { ok: true, uploaded };
  } catch (error) {
    fail(error);
  }
}

export async function retryCustomerInquiryDocumentAction(inquiryId: string) {
  try {
    const parsedId = idSchema.parse(inquiryId);
    const { supabase } = await requireCustomerInquiryAccess(parsedId);
    const admin = createSupabaseAdminClient();

    const { data: files, error: filesError } = await supabase
      .from('inquiry_files')
      .select('id,status')
      .eq('inquiry_id', parsedId);

    if (filesError) throw new ToolError('TRANSIENT', filesError.message);

    const failedFiles = (files ?? []).filter((file) => file.status === 'processing_failed');
    if (failedFiles.length === 0) {
      throw new ToolError('CONFLICT', 'There are no failed document files to retry.');
    }

    const fileIds = failedFiles.map((file) => file.id);

    // Access was already verified above. Use the service client for the state reset
    // so the retry cannot be silently blocked by customer-facing RLS.
    const { data: resetFiles, error: fileResetError } = await admin
      .from('inquiry_files')
      .update({
        status: 'uploaded',
        processed_at: null,
      })
      .in('id', fileIds)
      .eq('inquiry_id', parsedId)
      .select('id,status');

    if (fileResetError) throw new ToolError('TRANSIENT', fileResetError.message);
    if ((resetFiles ?? []).length !== fileIds.length) {
      throw new ToolError('CONFLICT', 'Document retry could not reset all failed attachments.');
    }

    const { error: processingResetError } = await admin
      .from('document_processing')
      .update({
        status: 'processing',
        error_code: null,
        error_message: null,
        completed_at: null,
        attempt_count: 0,
      })
      .in('file_id', fileIds);

    if (processingResetError) throw new ToolError('TRANSIENT', processingResetError.message);

    const { data: execution, error: executionError } = await admin
      .from('ai_executions')
      .select('id,status')
      .eq('inquiry_id', parsedId)
      .eq('task_key', `inquiry:${parsedId}:stage:document`)
      .maybeSingle();

    if (executionError) throw new ToolError('TRANSIENT', executionError.message);

    if (execution) {
      const { error } = await admin
        .from('ai_executions')
        .update({
          status: 'queued',
          error_code: null,
          error_message: null,
          completed_at: null,
          started_at: null,
          attempt_count: 0,
        })
        .eq('id', execution.id);

      if (error) throw new ToolError('TRANSIENT', error.message);
    } else {
      await admin.from('ai_executions').insert({
        task_key: `inquiry:${parsedId}:stage:document`,
        agent_id: 'document',
        inquiry_id: parsedId,
        status: 'queued',
        attempt_count: 0,
      });
    }

    await admin.from('timeline_events').insert({
      inquiry_id: parsedId,
      event_type: 'document_processing_retry_requested',
      visibility: 'customer',
      actor_type: 'customer',
      metadata: { file_ids: fileIds },
    });

    try {
      const workflowResult = await startInquiryWorkflow(parsedId);
      const [{ data: processingRows, error: processingReadError }, { data: fileRows, error: fileReadError }] = await Promise.all([
        admin
          .from('document_processing')
          .select('file_id,status,error_code,error_message,quality_flags,extracted_text')
          .in('file_id', fileIds),
        admin
          .from('inquiry_files')
          .select('id,original_name,status,storage_path')
          .in('id', fileIds),
      ]);

      if (processingReadError) {
        console.error('[ARAT][document-processing] could not read processing state', {
          inquiryId: parsedId,
          fileIds,
          error: processingReadError,
        });
      }
      if (fileReadError) {
        console.error('[ARAT][document-processing] could not read file state', {
          inquiryId: parsedId,
          fileIds,
          error: fileReadError,
        });
      }

      const failedRows = (processingRows ?? []).filter((row) => row.status === 'processing_failed');
      const failedFiles = (fileRows ?? []).filter((row) => row.status === 'processing_failed');
      const missingProcessingRows = fileIds.filter(
        (fileId) => !(processingRows ?? []).some((row) => row.file_id === fileId),
      );

      if (failedRows.length > 0 || failedFiles.length > 0 || missingProcessingRows.length > 0) {
        const firstFailure = failedRows[0];
        const firstFailedFile = failedFiles[0];
        const detail =
          firstFailure?.error_message ||
          firstFailure?.error_code ||
          (firstFailedFile ? `Attachment "${firstFailedFile.original_name}" is still marked processing_failed.` : null) ||
          (missingProcessingRows.length > 0 ? 'Document processing state is missing for the attachment.' : null) ||
          'Document processing failed.';

        console.error('[ARAT][document-processing] retry finished with failed state', {
          inquiryId: parsedId,
          fileIds,
          processingRows,
          fileRows,
          missingProcessingRows,
          detail,
        });

        revalidatePath(`/customer/inquiries/${parsedId}`);
        revalidatePath('/customer');
        return {
          ok: false,
          error: detail,
          outcome: workflowResult.outcome,
          processing: processingRows ?? [],
          files: fileRows ?? [],
        };
      }

      revalidatePath(`/customer/inquiries/${parsedId}`);
      revalidatePath('/customer');
      revalidatePath('/inquiries');
      return {
        ok: true,
        outcome: workflowResult.outcome,
        processing: processingRows ?? [],
      };
    } catch (workflowError) {
      const message = workflowError instanceof Error
        ? workflowError.message
        : 'Document processing could not be restarted.';
      revalidatePath(`/customer/inquiries/${parsedId}`);
      revalidatePath('/customer');
      revalidatePath('/inquiries');
      return { ok: false, error: message };
    }

    revalidatePath(`/customer/inquiries/${parsedId}`);
    revalidatePath('/customer');
    revalidatePath('/inquiries');

    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function getCustomerInquiryFileUrlAction(input: { inquiryId: string; fileId: string }) {
  try {
    const parsed = z.object({ inquiryId: idSchema, fileId: idSchema }).parse(input);
    const { supabase } = await requireCustomerInquiryAccess(parsed.inquiryId);

    const { data: file, error } = await supabase
      .from('inquiry_files')
      .select('id,storage_path,original_name,mime_type')
      .eq('id', parsed.fileId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (error || !file) throw new ToolError('NOT_FOUND', 'File not found');

    const { data, error: signedError } = await supabase.storage
      .from('inquiry-files')
      .createSignedUrl(file.storage_path, 300);

    if (signedError || !data?.signedUrl) {
      throw new ToolError('TRANSIENT', 'Could not create file access link');
    }

    return {
      ok: true,
      url: data.signedUrl,
      fileName: file.original_name,
      mimeType: file.mime_type,
    };
  } catch (error) {
    fail(error);
  }
}


export async function getAdminInquiryFileUrlAction(input: { inquiryId: string; fileId: string; download?: boolean }) {
  try {
    const parsed = z.object({ inquiryId: idSchema, fileId: idSchema, download: z.boolean().optional() }).parse(input);
    const { supabase } = await requireAdmin();
    const { data: file, error } = await supabase
      .from('inquiry_files')
      .select('id,storage_path,original_name,mime_type')
      .eq('id', parsed.fileId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (error || !file) throw new ToolError('NOT_FOUND', 'File not found');

    const { data, error: signedError } = await supabase.storage
      .from('inquiry-files')
      .createSignedUrl(file.storage_path, 300, parsed.download ? { download: file.original_name } : undefined);

    if (signedError || !data?.signedUrl) {
      throw new ToolError('TRANSIENT', 'Could not create file access link');
    }

    return {
      ok: true,
      url: data.signedUrl,
      fileName: file.original_name,
      mimeType: file.mime_type,
    };
  } catch (error) {
    fail(error);
  }
}

export async function startInquiryWorkflowAction(inquiryId: string) {
  try {
    const parsed = idSchema.parse(inquiryId);
    await requireAdmin();
    const result = await startInquiryWorkflow(parsed, 'admin_manual');

    // The scheduled worker is not available during local development.
    // Kick the inquiry-specific queue immediately so the workflow can advance
    // through newly queued stages without creating duplicate executions.
    const worker = await processQueuedWorkflow(5, parsed);

    revalidatePath('/inquiries');
    revalidatePath(`/inquiries/${parsed}`);
    return {
      ok: true,
      outcome: result.outcome,
      worker: {
        processed: worker.results.length,
        lastStage: worker.results.at(-1)?.stage ?? null,
        lastOutcome: worker.results.at(-1)?.outcome ?? null,
      },
    };
  } catch (error) {
    fail(error);
  }
}

export async function continueInquiryWorkflowAction(inquiryId: string) {
  try {
    const parsed = idSchema.parse(inquiryId);
    await requireAdmin();
    const result = await continueInquiryWorkflow(parsed);
    const worker = ['saved_research_available', 'already_running', 'rfq_approval_required'].includes(result.outcome)
      ? null
      : await processQueuedWorkflow(5, parsed);
    const failedStage = worker?.results.find((stage) => stage.error);
    revalidatePath('/processing');
    revalidatePath('/inquiries');
    if (failedStage) return { ok: false as const, error: 'Workflow processing failed. Check the execution details.' };
    revalidatePath(`/inquiries/${parsed}`);
    return { ok: true as const, outcome: result.outcome };
  } catch (error) {
    console.error('Continue inquiry workflow failed', inquiryId, error);
    return { ok: false as const, error: 'Workflow processing failed. Check the execution details.' };
  }
}

export async function approveSupplierCandidateAction(input: { inquiryId: string; candidateId: string }) {
  try {
    const parsed = z.object({ inquiryId: idSchema, candidateId: idSchema }).parse(input);
    const { supabase, user } = await requireAdmin();

    const { data: candidate, error: readError } = await supabase
      .from('supplier_candidates')
      .select('id,status,supplier_id,proposed_name,proposed_country,proposed_website')
      .eq('id', parsed.candidateId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (readError || !candidate) throw new ToolError('NOT_FOUND', 'Supplier candidate not found');
    if (candidate.status !== 'finalized') throw new ToolError('CONFLICT', 'Candidate must be finalized before adding a supplier');
    if (candidate.supplier_id) throw new ToolError('CONFLICT', 'Supplier is already attached to this candidate');
    if (!candidate.proposed_country) throw new ToolError('VALIDATION', 'Supplier country is required before adding the supplier');

    if (supplierNameIssue(candidate.proposed_name)) throw new ToolError('VALIDATION', supplierNameIssue(candidate.proposed_name)!);
    if (!candidate.proposed_website) throw new ToolError('VALIDATION','A supplier website is required');
    const { data: supplierId, error: supplierError } = await supabase.rpc('arat_resolve_discovered_supplier', {
      p_name: candidate.proposed_name, p_country: candidate.proposed_country, p_website: candidate.proposed_website,
      p_description: null,
    });
    if (supplierError || typeof supplierId !== 'string') throw new ToolError('CONFLICT',supplierError?.message ?? 'Supplier creation failed');
    const supplier = { id: supplierId };

    const { error: candidateError } = await supabase
      .from('supplier_candidates')
      .update({ supplier_id: supplier.id })
      .eq('id', candidate.id)
      .eq('status', 'finalized')
      .is('supplier_id', null);

    if (candidateError) throw new ToolError('CONFLICT', candidateError.message);

    await supabase.from('supplier_sources').insert({
      supplier_id: supplier.id,
      source_type: 'AI Research',
      source_url: candidate.proposed_website,
      source_name: candidate.proposed_name,
      evidence: { candidate_id: candidate.id },
    });

    await supabase.from('supplier_verification_history').insert({
      supplier_id: supplier.id,
      old_status: 'unverified',
      new_status: 'pending',
      reason: 'Admin approved supplier candidate',
      changed_by: user.id,
      agent_id: 'supplier_discovery',
    });

    await supabase.from('timeline_events').insert({
      inquiry_id: parsed.inquiryId,
      event_type: 'supplier_candidate_approved',
      visibility: 'admin',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { candidate_id: candidate.id, supplier_id: supplier.id },
    });

    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    revalidatePath('/suppliers');
    return { ok: true, supplierId: supplier.id };
  } catch (error) {
    fail(error);
  }
}


export async function finalizeSupplierCandidateAction(input: { inquiryId: string; candidateId: string }) {
  try {
    const parsed = z.object({ inquiryId: idSchema, candidateId: idSchema }).parse(input);
    const { supabase, user } = await requireAdmin();

    const { data: candidate, error: readError } = await supabase
      .from('supplier_candidates')
      .select('id,status,proposed_name,proposed_country,proposed_website')
      .eq('id', parsed.candidateId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (readError || !candidate) throw new ToolError('NOT_FOUND', 'Supplier candidate not found');
    if (candidate.status !== 'proposed') throw new ToolError('CONFLICT', 'Only proposed candidates can be finalized');

    const { data, error } = await supabase
      .from('supplier_candidates')
      .update({ status: 'finalized' })
      .eq('id', parsed.candidateId)
      .eq('inquiry_id', parsed.inquiryId)
      .eq('status', 'proposed')
      .select('id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Candidate changed. Refresh and try again.');

    await supabase.from('timeline_events').insert({
      inquiry_id: parsed.inquiryId,
      event_type: 'supplier_candidate_finalized',
      visibility: 'admin',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { candidate_id: parsed.candidateId },
    });

    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    revalidatePath('/suppliers');
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function approveClarificationAction(input: { inquiryId: string; clarificationId: string }) {
  try {
    const parsed = z.object({ inquiryId: idSchema, clarificationId: idSchema }).parse(input);
    const { user } = await requireAdmin();
    const supabase = createSupabaseAdminClient();
    const { data, error } = await supabase
      .from('clarifications')
      .update({ status: 'pending_approval', approved_by: user.id, approved_at: new Date().toISOString() })
      .eq('id', parsed.clarificationId)
      .eq('inquiry_id', parsed.inquiryId)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();

    if (error) {
      console.error('Clarification approval update failed', { code: error.code });
      return { ok: false, error: 'Could not approve the clarification. Try again.' } as const;
    }
    if (!data) {
      const { data: current } = await supabase.from('clarifications')
        .select('status')
        .eq('id', parsed.clarificationId)
        .eq('inquiry_id', parsed.inquiryId)
        .maybeSingle();
      if (current?.status === 'pending_approval') return { ok: true } as const;
      return { ok: false, error: 'Only a draft clarification can be approved.' } as const;
    }
    await supabase.from('timeline_events').insert({
      inquiry_id: parsed.inquiryId,
      event_type: 'clarification_pending_approval',
      visibility: 'admin',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { clarification_id: parsed.clarificationId },
    });
    revalidatePath('/processing');
    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    return { ok: true } as const;
  } catch (error) {
    fail(error);
  }
}

export async function sendClarificationAction(input: { inquiryId: string; clarificationId: string; reminder?: boolean }) {
  try {
    const parsed = z.object({
      inquiryId: idSchema,
      clarificationId: idSchema,
      reminder: z.boolean().default(false),
    }).parse(input);
    const { supabase, user } = await requireAdmin();

    const { data: clarification, error: readError } = await supabase
      .from('clarifications')
      .select('id,requirement_id,question,status,sent_at,answered_at')
      .eq('id', parsed.clarificationId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (readError || !clarification) throw new ToolError('NOT_FOUND', 'Clarification not found');
    if (!clarification.requirement_id) throw new ToolError('VALIDATION', 'Clarification is not linked to a requirement');
    if (parsed.reminder && (clarification.status !== 'sent' || clarification.answered_at ||
      !clarification.sent_at || Date.now() - Date.parse(clarification.sent_at) < 3 * 24 * 60 * 60 * 1000)) {
      throw new ToolError('CONFLICT', 'A reminder is available after three days without a reply.');
    }
    if (!parsed.reminder && clarification.status !== 'pending_approval') {
      throw new ToolError('CONFLICT', 'Only approved clarifications can be sent');
    }

    const { data: inquiry } = await supabase
      .from('inquiries')
      .select('id,reference,title,customer_id')
      .eq('id', parsed.inquiryId)
      .single();

    if (!inquiry) throw new ToolError('NOT_FOUND', 'Inquiry not found');

    const { data: customer } = await supabase
      .from('customers')
      .select('id,email,name,company_name,user_id')
      .eq('id', inquiry.customer_id)
      .single();

    if (!customer?.email) throw new ToolError('VALIDATION', 'Customer email is not configured');

    const appUrl = process.env.NEXT_PUBLIC_APP_URL;
    const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
    if (!appUrl || !from) {
      throw new ToolError('VALIDATION', 'Email sending is not configured for this environment. Configure the sender address and email service before sending.');
    }

    const customerName = customer.company_name || customer.name;
    const escapeHtml = (value: string) => value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');

    const { data: previousSend, error: historyError } = await supabase
      .from('communications')
      .select('id,provider_message_id')
      .eq('inquiry_id', inquiry.id)
      .eq('customer_id', customer.id)
      .eq('direction', 'outgoing')
      .eq('channel', 'email')
      .contains('metadata', { type: 'clarification', clarification_id: clarification.id, ...(parsed.reminder ? { reminder: true } : {}) })
      .limit(1)
      .maybeSingle();

    if (historyError) throw new ToolError('TRANSIENT', 'Could not check clarification email history.');
    if (previousSend?.provider_message_id) {
      throw new ToolError('CONFLICT', 'This clarification email has already been sent');
    }

    const inquiryUrl = `${appUrl.replace(/\/$/, '')}/customer/inquiries/${inquiry.id}#clarifications`;
    const subject = `Quick clarification on your request — ${inquiry.reference} — ${clarification.id.slice(0, 8)}`;
    const question = clarification.question.trim().replace(/\s+/g, ' ');
    const firstQuestionEnd = question.indexOf('?');
    const firstQuestion = firstQuestionEnd >= 0 ? question.slice(0, firstQuestionEnd + 1) : question;
    const summary = firstQuestion.length <= 260
      ? firstQuestion
      : 'Could you confirm a few details so we can continue with your request?';
    const instruction = 'You can review the full question and send your answer in ARAT.';
    const senderName = /@aryaautomation\.com$/i.test(from) ? 'ARAT Procurement | Arya Automation' : 'ARAT Procurement';
    const sender = /^[^\s<>,]+@[^\s<>,]+$/.test(from) ? `"${senderName}" <${from}>` : from;

    const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#f4f6f8;font-family:Arial,sans-serif;line-height:1.6;color:#17202a">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8">
      <tr><td align="center" style="padding:24px 12px">
        <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e1e6eb;border-radius:12px;text-align:left">
          <tr><td style="padding:24px">
            <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${parsed.reminder ? 'Reminder about your request' : 'Quick clarification on your request'}</h1>
            <p>Hello ${escapeHtml(customerName)},</p>
            <p>${escapeHtml(summary)}</p>
            <p>${instruction}</p>
            <p style="margin:22px 0"><a href="${escapeHtml(inquiryUrl)}" style="display:inline-block;padding:11px 18px;background:#17202a;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold">View request and respond</a></p>
            <p>Thank you,<br>ARAT Procurement Team</p>
            <p style="margin-bottom:0;color:#52606d;font-size:13px">Request reference: ${escapeHtml(inquiry.reference)}</p>
          </td></tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td></tr>
    </table>
  </body>
</html>`;

    const text = `Hello ${customerName},

${summary}

${instruction}
View request and respond: ${inquiryUrl}

Thank you,
ARAT Procurement Team

Request reference: ${inquiry.reference}`;

    const provider = getEmailProvider();
    const result = await provider.send({
      from: sender,
      to: [customer.email],
      subject,
      html,
      text,
      idempotencyKey: `clarification-${clarification.id}${parsed.reminder ? '-reminder' : ''}`,
      inquiryId: parsed.inquiryId,
    });

    const adminSupabase = createSupabaseAdminClient();

    // Persist the provider message before changing the clarification state.
    // If the state update fails after the provider accepted the message, a retry
    // will still see this communication and cannot send the same email again.
    const { error: communicationError } = await adminSupabase.from('communications').insert({
      inquiry_id: parsed.inquiryId,
      customer_id: customer.id,
      direction: 'outgoing',
      channel: 'email',
      provider_message_id: result.providerMessageId,
      thread_id: result.threadId ?? null,
      subject,
      body: text,
      sent_at: result.sentAt,
      metadata: {
        type: 'clarification',
        clarification_id: clarification.id,
        ...(parsed.reminder ? { reminder: true } : {}),
      },
    });

    if (communicationError) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: parsed.inquiryId,
        agent_id: 'orchestrator',
        alert_type: 'CLARIFICATION_EMAIL_LOG_CONFLICT',
        message: `Clarification email was accepted by the provider but could not be recorded. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'Email was sent, but could not be recorded. Check the inquiry before retrying.');
    }

    if (parsed.reminder) {
      revalidatePath('/processing');
      return { ok: true, providerMessageId: result.providerMessageId };
    }

    const { data, error } = await adminSupabase
      .from('clarifications')
      .update({ status: 'sent', sent_at: result.sentAt })
      .eq('id', clarification.id)
      .eq('inquiry_id', parsed.inquiryId)
      .eq('status', 'pending_approval')
      .select('id')
      .single();

    if (error || !data) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: parsed.inquiryId,
        agent_id: 'orchestrator',
        alert_type: 'CLARIFICATION_EMAIL_STATE_CONFLICT',
        message: `Clarification email was accepted by the provider and recorded, but the clarification state could not be updated. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'Email was sent and recorded, but the clarification state could not be updated. Check the inquiry.');
    }

    if (customer.user_id) {
      await adminSupabase.from('notifications').insert({
        user_id: customer.user_id,
        category: 'customer',
        priority: 'normal',
        title: 'More information required',
        message: `Please answer the clarification for request ${inquiry.reference}.`,
        record_type: 'clarification',
        record_id: clarification.id,
        action_url: `/customer/inquiries/${inquiry.id}`,
      });
    }

    await supabase.from('timeline_events').insert({
      inquiry_id: parsed.inquiryId,
      event_type: 'clarification_sent',
      visibility: 'customer',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { clarification_id: clarification.id },
    });

    revalidatePath('/inquiries');
    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    revalidatePath(`/customer/inquiries/${parsed.inquiryId}`);
    return { ok: true, providerMessageId: result.providerMessageId };
  } catch (error) {
    fail(error);
  }
}

export async function answerClarificationAction(input: { inquiryId: string; clarificationId: string; answer: string }) {
  try {
    const parsed = z.object({
      inquiryId: idSchema,
      clarificationId: idSchema,
      answer: z.string().trim().min(1),
    }).parse(input);

    const { user } = await requireCustomerInquiryAccess(parsed.inquiryId);
    const result = await applyCustomerClarificationAnswer({
      inquiryId: parsed.inquiryId,
      clarificationId: parsed.clarificationId,
      answer: parsed.answer,
      customerUserId: user.id,
    });

    if (result.duplicate) {
      throw new ToolError('CONFLICT', 'This clarification has already been answered');
    }

    const adminSupabase = createSupabaseAdminClient();

    // The customer's old "More information required" notification is no longer
    // actionable once this clarification has been answered. Mark the exact
    // clarification notification as read so the customer notification count
    // does not remain stuck on an already-resolved action.
    await adminSupabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', user.id)
      .eq('record_type', 'clarification')
      .eq('record_id', parsed.clarificationId)
      .eq('title', 'More information required')
      .is('read_at', null);

    // Do not notify the customer again just to confirm their own answer.
    // The next actionable event belongs to the procurement team.
    const { data: adminProfiles } = await adminSupabase
      .from('profiles')
      .select('user_id')
      .eq('role', 'admin')
      .eq('status', 'active');

    if (adminProfiles?.length) {
      await adminSupabase.from('notifications').insert(
        adminProfiles.map((adminProfile) => ({
          user_id: adminProfile.user_id,
          category: 'task',
          priority: 'normal',
          title: 'Customer answered clarification',
          message: `Customer answered a clarification for request ${parsed.inquiryId}.`,
          record_type: 'clarification',
          record_id: parsed.clarificationId,
          action_url: `/inquiries/${parsed.inquiryId}`,
        })),
      );
    }

    revalidatePath('/inquiries');
    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    revalidatePath('/customer');
    revalidatePath(`/customer/inquiries/${parsed.inquiryId}`);
    return { ok: true, requirementId: result.requirementId };
  } catch (error) {
    fail(error);
  }
}

export async function updateInquiryAction(input: {
  inquiryId: string;
  title: string;
  description: string;
  expectedVersion: number;
}) {
  try {
    const parsed = z.object({
      inquiryId: idSchema,
      title: z.string().min(1),
      description: z.string(),
      expectedVersion: z.number().int().positive(),
    }).parse(input);

    const { supabase } = await requireAdmin();
    const { data: current, error: readError } = await supabase
      .from('inquiries').select('id,current_version').eq('id', parsed.inquiryId).single();

    if (readError || !current) throw new ToolError('NOT_FOUND', 'Inquiry not found');
    if (current.current_version !== parsed.expectedVersion) throw new ToolError('CONFLICT', 'Inquiry changed. Refresh and try again.');

    const { data, error } = await supabase.from('inquiries')
      .update({
        title: parsed.title,
        description: parsed.description,
        current_version: current.current_version + 1,
      })
      .eq('id', parsed.inquiryId)
      .eq('current_version', current.current_version)
      .select('id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Inquiry update conflict');
    revalidatePath('/inquiries');
    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function updateRequirementAction(input: {
  inquiryId: string;
  requirementId: string;
  value: string;
  status: 'open' | 'clarification_required' | 'confirmed' | 'rejected';
}) {
  try {
    const parsed = z.object({
      inquiryId: idSchema,
      requirementId: idSchema,
      value: z.string().min(1),
      status: z.enum(['open', 'clarification_required', 'confirmed', 'rejected']),
    }).parse(input);

    const { supabase, user } = await requireAdmin();
    const { data: current, error: readError } = await supabase
      .from('requirements')
      .select('id,inquiry_id,value,status,current_version')
      .eq('id', parsed.requirementId)
      .eq('inquiry_id', parsed.inquiryId)
      .single();

    if (readError || !current) throw new ToolError('NOT_FOUND', 'Requirement not found');

    const { data, error } = await supabase.from('requirements')
      .update({
        value: parsed.value,
        status: parsed.status,
        admin_edited: true,
        current_version: current.current_version + 1,
      })
      .eq('id', current.id)
      .eq('current_version', current.current_version)
      .select('id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Requirement update conflict');

    await supabase.from('requirement_history').insert({
      requirement_id: current.id,
      old_value: current.value,
      new_value: parsed.value,
      old_status: current.status,
      new_status: parsed.status,
      actor_type: 'admin',
      actor_user_id: user.id,
      reason: 'Admin edit',
    });

    revalidatePath(`/inquiries/${parsed.inquiryId}`);
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function prepareSupplierRfqsAction(input: { inquiryId: string; candidateIds: string[]; includeArya: boolean }) {
  const values = z.object({ inquiryId: idSchema, candidateIds: z.array(idSchema).max(100), includeArya: z.boolean() }).parse(input);
  const { user } = await requireAdmin();
  if (!values.candidateIds.length && !values.includeArya) return { rfqIds: [], issues: [] };
  const result = await prepareSelectedSupplierRfqs(values, user.id);
  revalidatePath(`/inquiries/${values.inquiryId}`);
  revalidatePath('/processing');
  revalidatePath('/rfqs');
  return result;
}

export async function getSupplierReplyAttachmentAction(input: { inquiryId: string; responseId: string; index: number }) {
  const values = z.object({ inquiryId: idSchema, responseId: idSchema, index: z.number().int().nonnegative() }).parse(input);
  await requireAdmin();
  const supabase = createSupabaseAdminClient();
  const { data, error } = await supabase.from('supplier_responses').select('attachments')
    .eq('id', values.responseId).eq('inquiry_id', values.inquiryId).single();
  const attachment = Array.isArray(data?.attachments) ? data.attachments[values.index] : null;
  const prefix = `${values.inquiryId}/supplier-responses/`;
  if (error || !attachment || typeof attachment.storagePath !== 'string' || !attachment.storagePath.startsWith(prefix)) {
    throw new ToolError('NOT_FOUND', 'Supplier reply attachment not found');
  }
  const name = typeof attachment.fileName === 'string' ? attachment.fileName : 'attachment';
  const signed = await supabase.storage.from('supplier-email-attachments').createSignedUrl(attachment.storagePath, 60, { download: name });
  if (signed.error || !signed.data) throw new ToolError('TRANSIENT', 'Could not download the attachment');
  return { url: signed.data.signedUrl };
}

export async function removeInquirySupplierAction(input: { inquiryId: string; candidateId: string }) {
  const values = z.object({ inquiryId: idSchema, candidateId: idSchema }).parse(input);
  const { user } = await requireAdmin();
  const supabase = createSupabaseAdminClient();
  const { data: candidate, error: readError } = await supabase.from('supplier_candidates').select('id,supplier_id')
    .eq('id', values.candidateId).eq('inquiry_id', values.inquiryId).single();
  if (readError || !candidate) throw new ToolError('NOT_FOUND', 'Supplier candidate not found');

  if (candidate.supplier_id) {
    const cancellation = await supabase.from('rfqs').update({
      status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: user.id,
      cancellation_reason: 'Supplier removed from inquiry by admin',
    }).eq('inquiry_id', values.inquiryId).eq('supplier_id', candidate.supplier_id).in('status', ['draft', 'pending_approval', 'approved']);
    if (cancellation.error) throw new ToolError('CONFLICT', 'Could not cancel the unsent RFQs for this supplier');
  }

  let update = supabase.from('supplier_candidates').update({ status: 'admin_removed' })
    .eq('inquiry_id', values.inquiryId).in('status', ['proposed', 'finalized']);
  update = candidate.supplier_id ? update.eq('supplier_id', candidate.supplier_id) : update.eq('id', candidate.id);
  const { error } = await update;
  if (error) throw new ToolError('CONFLICT', 'Could not remove supplier from inquiry');

  await supabase.from('timeline_events').insert({
    inquiry_id: values.inquiryId, actor_type: 'admin', actor_user_id: user.id, visibility: 'admin',
    event_type: 'supplier_candidate_removed', metadata: { candidate_id: candidate.id, supplier_id: candidate.supplier_id },
  });
  revalidatePath(`/inquiries/${values.inquiryId}`);
  revalidatePath('/processing');
  revalidatePath('/rfqs');
  revalidatePath('/suppliers');
  return { ok: true as const };
}

export async function updateRfqDraftAction(input: { id: string; subject: string; body: string; originalSubject: string; originalBody: string }) {
  try {
    const values = z.object({
      id: idSchema, subject: z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/),
      body: z.string().trim().min(1).max(30000), originalSubject: z.string(), originalBody: z.string(),
    }).parse(input);
    await requireAdmin();
    const supabase = createSupabaseAdminClient();
    const { data, error } = await supabase.from('rfqs')
      .update({ subject: values.subject, body: values.body })
      .eq('id', values.id).in('status', ['draft', 'pending_approval'])
      .eq('subject', values.originalSubject).eq('body', values.originalBody)
      .select('inquiry_id').single();
    if (error || !data) throw new ToolError('CONFLICT', 'The draft changed. Reload the page before editing.');
    revalidatePath('/rfqs');
    revalidatePath('/processing');
    revalidatePath('/inquiries/' + data.inquiry_id);
    return { ok: true as const };
  } catch (error) {
    console.error('RFQ draft update failed', error);
    return { ok: false as const };
  }
}

export async function setSupplierVerificationAction(input: { inquiryId: string; candidateId: string; verified: boolean }) {
  try {
    const values = z.object({ inquiryId: idSchema, candidateId: idSchema, verified: z.boolean() }).parse(input);
    const { user } = await requireAdmin();
    const supabase = createSupabaseAdminClient();
    const { data: candidate, error: candidateError } = await supabase.from('supplier_candidates')
      .select('supplier_id').eq('id', values.candidateId).eq('inquiry_id', values.inquiryId)
      .in('status', ['proposed', 'finalized']).single();
    if (candidateError || !candidate?.supplier_id) throw new ToolError('NOT_FOUND', 'Supplier not found');
    const { data: supplier, error: readError } = await supabase.from('suppliers')
      .select('verification_status').eq('id', candidate.supplier_id)
      .is('deleted_at', null).is('canonical_supplier_id', null).eq('identity_needs_review', false).single();
    if (readError || !supplier) throw new ToolError('CONFLICT', 'Supplier identity requires review');
    const status = values.verified ? 'verified' : 'unverified';
    if (supplier.verification_status === status) return { ok: true as const };
    const { error } = await supabase.from('suppliers')
      .update({ verification_status: status, last_verified_at: values.verified ? new Date().toISOString() : null })
      .eq('id', candidate.supplier_id).eq('verification_status', supplier.verification_status)
      .is('deleted_at', null).is('canonical_supplier_id', null).eq('identity_needs_review', false).select('id').single();
    if (error) throw error;
    const history = await supabase.from('supplier_verification_history').insert({
      supplier_id: candidate.supplier_id, old_status: supplier.verification_status, new_status: status,
      changed_by: user.id, reason: 'Manual verification from inquiry',
    });
    if (history.error) console.error('Supplier verification history insert failed', history.error);
    revalidatePath('/suppliers');
    revalidatePath('/processing');
    revalidatePath('/inquiries/' + values.inquiryId);
    return { ok: true as const };
  } catch (error) {
    console.error('Supplier verification failed', error);
    return { ok: false as const };
  }
}

export async function approveRfqAction(rfqId: string) {
  try {
    const parsed = idSchema.parse(rfqId);
    const { user } = await requireAdmin();
    const supabase = createSupabaseAdminClient();
    const { data, error } = await supabase.from('rfqs')
      .update({ status: 'approved', approved_by: user.id, approved_at: new Date().toISOString() })
      .eq('id', parsed)
      .eq('status', 'pending_approval')
      .select('id,inquiry_id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'RFQ is not awaiting approval');
    revalidatePath('/rfqs');
    revalidatePath(`/inquiries/${data.inquiry_id}`);
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function sendRfqAction(rfqId: string) {
  try {
    const parsed = idSchema.parse(rfqId);
    const { supabase, user } = await requireAdmin();

    const { data: rfq, error: rfqError } = await supabase
      .from('rfqs')
      .select('id,inquiry_id,supplier_id,status,subject,body,recipient_email,sender_email')
      .eq('id', parsed)
      .single();

    if (rfqError || !rfq) throw new ToolError('NOT_FOUND', 'RFQ not found');
    if (rfq.status !== 'approved') throw new ToolError('CONFLICT', 'Only approved RFQs can be sent');
    await requireSendableSupplier(rfq.supplier_id);
    if (!rfq.recipient_email) throw new ToolError('VALIDATION', 'RFQ recipient email is missing');

    const from = rfq.sender_email || process.env.PURCHASE_DEP_EMAIL || process.env.EMAIL_FROM;
    if (!from) throw new ToolError('VALIDATION', 'PURCHASE_DEP_EMAIL or EMAIL_FROM must be configured');

    const adminSupabase = createSupabaseAdminClient();
    const { data: previous } = await adminSupabase
      .from('communications')
      .select('id,provider_message_id')
      .eq('rfq_id', rfq.id)
      .eq('direction', 'outgoing')
      .eq('channel', 'email')
      .limit(1)
      .maybeSingle();

    if (previous?.provider_message_id) throw new ToolError('CONFLICT', 'This RFQ has already been sent');

    const provider = getEmailProvider();
    const result = await provider.send({
      from,
      to: [rfq.recipient_email],
      subject: rfq.subject,
      html: `<!doctype html><html><body style="font-family:Arial,sans-serif;line-height:1.6;color:#17202a"><p>${escapeHtml(rfq.body).replaceAll('\\n','<br />')}</p></body></html>`,
      text: rfq.body,
      idempotencyKey: `rfq-${rfq.id}`,
      inquiryId: rfq.inquiry_id,
    });

    const { error: communicationError } = await adminSupabase.from('communications').insert({
      inquiry_id: rfq.inquiry_id,
      supplier_id: rfq.supplier_id,
      rfq_id: rfq.id,
      direction: 'outgoing',
      channel: 'email',
      provider_message_id: result.providerMessageId,
      thread_id: result.threadId ?? null,
      subject: rfq.subject,
      body: rfq.body,
      sent_at: result.sentAt,
      metadata: { type: 'supplier_rfq', rfq_id: rfq.id },
    });

    if (communicationError) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: rfq.inquiry_id,
        agent_id: 'rfq',
        alert_type: 'RFQ_EMAIL_LOG_CONFLICT',
        message: `RFQ email was accepted by the provider but could not be recorded. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'RFQ was sent but could not be recorded. Check the RFQ before retrying.');
    }

    const { data: sent, error: updateError } = await adminSupabase
      .from('rfqs')
      .update({ status: 'sent', sent_at: result.sentAt })
      .eq('id', rfq.id)
      .eq('status', 'approved')
      .select('id')
      .single();

    if (updateError || !sent) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: rfq.inquiry_id,
        agent_id: 'rfq',
        alert_type: 'RFQ_EMAIL_STATE_CONFLICT',
        message: `RFQ email was sent and recorded, but RFQ state could not be changed to Sent. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'RFQ was sent and recorded, but its state could not be updated.');
    }

    await adminSupabase.from('audit_logs').insert({
      actor_type: 'admin',
      actor_user_id: user.id,
      action: 'rfq_sent',
      record_type: 'rfq',
      record_id: rfq.id,
      before_data: { status: 'approved' },
      after_data: { status: 'sent', sent_at: result.sentAt },
      metadata: { provider_message_id: result.providerMessageId, recipient: rfq.recipient_email },
    });

    await adminSupabase.from('timeline_events').insert({
      inquiry_id: rfq.inquiry_id,
      event_type: 'rfq_sent',
      visibility: 'admin',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { rfq_id: rfq.id, supplier_id: rfq.supplier_id, provider_message_id: result.providerMessageId },
    });

    revalidatePath('/rfqs');
    revalidatePath(`/inquiries/${rfq.inquiry_id}`);
    return { ok: true, providerMessageId: result.providerMessageId };
  } catch (error) {
    fail(error);
  }
}

export async function approveAndSendSelectedRfqsAction(input: { inquiryId: string; rfqIds: string[] }) {
  const { inquiryId, rfqIds } = z.object({ inquiryId: idSchema, rfqIds: z.array(idSchema).min(1).max(30) }).parse(input);
  await requireAdmin();
  const supabase = createSupabaseAdminClient();
  const ids = [...new Set(rfqIds)];
  const { data: rfqs, error } = await supabase.from('rfqs').select('id,supplier_id,status').eq('inquiry_id', inquiryId).in('id', ids);
  if (error || rfqs?.length !== ids.length) throw new ToolError('NOT_FOUND', 'RFQ selection changed');

  const sent: string[] = [];
  const failed: string[] = [];
  for (const rfq of rfqs) {
    if (['sent', 'completed'].includes(rfq.status)) continue;
    try {
      await requireSendableSupplier(rfq.supplier_id);
      if (rfq.status === 'pending_approval') await approveRfqAction(rfq.id);
      await sendRfqAction(rfq.id);
      sent.push(rfq.id);
    } catch (error) {
      console.error('Selected supplier RFQ failed', rfq.id, error);
      failed.push(rfq.id);
    }
  }
  revalidatePath(`/inquiries/${inquiryId}`);
  revalidatePath('/processing');
  revalidatePath('/rfqs');
  return { sent, failed };
}

export async function createExchangeRateAction(input: {
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  validFrom: string;
  validUntil?: string;
  source?: string;
}) {
  try {
    const parsed = z.object({
      fromCurrency: z.string().trim().toUpperCase().length(3),
      toCurrency: z.string().trim().toUpperCase().length(3),
      rate: z.number().positive(),
      validFrom: z.string().date(),
      validUntil: z.string().date().optional(),
      source: z.string().trim().max(200).optional(),
    }).refine((v) => v.fromCurrency !== v.toCurrency, {
      message: 'Currencies must be different',
      path: ['toCurrency'],
    }).refine((v) => !v.validUntil || v.validUntil >= v.validFrom, {
      message: 'Valid until must be on or after valid from',
      path: ['validUntil'],
    }).parse(input);

    const { supabase, user } = await requireAdmin();
    const { data, error } = await supabase
      .from('exchange_rates')
      .insert({
        from_currency: parsed.fromCurrency,
        to_currency: parsed.toCurrency,
        rate: parsed.rate,
        valid_from: parsed.validFrom,
        valid_until: parsed.validUntil ?? null,
        source: parsed.source || null,
        status: 'proposed',
        approved_by: null,
        approved_at: null,
      })
      .select('id,status')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', error?.message ?? 'Exchange rate creation failed');

    await supabase.from('audit_logs').insert({
      actor_type: 'admin',
      actor_user_id: user.id,
      action: 'exchange_rate_created',
      record_type: 'exchange_rate',
      record_id: data.id,
      after_data: {
        from_currency: parsed.fromCurrency,
        to_currency: parsed.toCurrency,
        rate: parsed.rate,
        valid_from: parsed.validFrom,
        valid_until: parsed.validUntil ?? null,
        source: parsed.source || null,
        status: 'proposed',
      },
    });

    revalidatePath('/settings');
    return { ok: true, id: data.id };
  } catch (error) {
    fail(error);
  }
}

export async function approveExchangeRateAction(rateId: string) {
  try {
    const parsed = idSchema.parse(rateId);
    const { supabase, user } = await requireAdmin();

    const { data: rate, error: readError } = await supabase
      .from('exchange_rates')
      .select('id,status,from_currency,to_currency,rate,valid_from,valid_until')
      .eq('id', parsed)
      .single();

    if (readError || !rate) throw new ToolError('NOT_FOUND', 'Exchange rate not found');
    if (rate.status !== 'proposed') throw new ToolError('CONFLICT', 'Only proposed exchange rates can be approved');

    const { data: approvedRates, error: approvedRatesError } = await supabase
      .from('exchange_rates')
      .select('id,valid_from,valid_until')
      .eq('status', 'approved')
      .eq('from_currency', rate.from_currency)
      .eq('to_currency', rate.to_currency)
      .neq('id', rate.id);

    if (approvedRatesError) throw new ToolError('TRANSIENT', approvedRatesError.message);

    const proposedStart = new Date(rate.valid_from + 'T00:00:00Z').getTime();
    const proposedEnd = rate.valid_until ? new Date(rate.valid_until + 'T00:00:00Z').getTime() : Number.POSITIVE_INFINITY;
    const overlaps = (approvedRates ?? []).some((existing) => {
      const existingStart = new Date(existing.valid_from + 'T00:00:00Z').getTime();
      const existingEnd = existing.valid_until
        ? new Date(existing.valid_until + 'T00:00:00Z').getTime()
        : Number.POSITIVE_INFINITY;
      return existingStart <= proposedEnd && proposedStart <= existingEnd;
    });

    if (overlaps) {
      throw new ToolError('CONFLICT', 'An approved exchange rate overlaps this currency pair and validity period');
    }

    const { data, error } = await supabase
      .from('exchange_rates')
      .update({ status: 'approved', approved_by: user.id, approved_at: new Date().toISOString() })
      .eq('id', parsed)
      .eq('status', 'proposed')
      .select('id,status')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Exchange rate changed. Refresh and try again.');

    await supabase.from('audit_logs').insert({
      actor_type: 'admin',
      actor_user_id: user.id,
      action: 'exchange_rate_approved',
      record_type: 'exchange_rate',
      record_id: rate.id,
      before_data: { status: rate.status },
      after_data: { status: 'approved' },
    });

    revalidatePath('/settings');
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function rejectExchangeRateAction(rateId: string) {
  try {
    const parsed = idSchema.parse(rateId);
    const { supabase, user } = await requireAdmin();

    const { data, error } = await supabase
      .from('exchange_rates')
      .update({ status: 'rejected', approved_by: null, approved_at: null })
      .eq('id', parsed)
      .eq('status', 'proposed')
      .select('id,status')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Exchange rate is not in Proposed state');

    await supabase.from('audit_logs').insert({
      actor_type: 'admin',
      actor_user_id: user.id,
      action: 'exchange_rate_rejected',
      record_type: 'exchange_rate',
      record_id: rateId,
      before_data: { status: 'proposed' },
      after_data: { status: 'rejected' },
    });

    revalidatePath('/settings');
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}

export async function createCustomerPricingRuleAction(input: {
  name: string;
  markupPercent: number;
  roundingIncrement?: number;
}) {
  try {
    const parsed = z.object({
      name: z.string().trim().min(1).max(200),
      markupPercent: z.number().min(0),
      roundingIncrement: z.number().positive().optional(),
    }).parse(input);
    const { supabase, user } = await requireAdmin();
    const { data, error } = await supabase
      .from('customer_pricing_rules')
      .insert({
        name: parsed.name,
        markup_percent: parsed.markupPercent,
        rounding_increment: parsed.roundingIncrement ?? null,
        status: 'pending_approval',
        created_by: user.id,
      })
      .select('id,status')
      .single();
    if (error || !data) throw new ToolError('CONFLICT', error?.message ?? 'Pricing rule creation failed');
    revalidatePath('/settings');
    return { ok: true, id: data.id };
  } catch (error) {
    fail(error);
  }
}

export async function approveCustomerPricingRuleAction(ruleId: string) {
  try {
    const parsed = idSchema.parse(ruleId);
    const { supabase, user } = await requireAdmin();
    const { data: existing } = await supabase
      .from('customer_pricing_rules')
      .select('id,status')
      .eq('status', 'approved')
      .maybeSingle();
    if (existing) throw new ToolError('CONFLICT', 'An approved customer pricing rule already exists');
    const { data, error } = await supabase
      .from('customer_pricing_rules')
      .update({ status: 'approved', approved_by: user.id, approved_at: new Date().toISOString() })
      .eq('id', parsed)
      .eq('status', 'pending_approval')
      .select('id,status')
      .single();
    if (error || !data) throw new ToolError('CONFLICT', 'Pricing rule is not awaiting approval');
    revalidatePath('/settings');
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}


async function recordCustomerQuoteDecision(input: {
  quoteId: string;
  decision: 'accept' | 'reject' | 'revision';
  reason?: string;
  text?: string;
}) {
  const { supabase } = await requireCustomerAccess();
  const { data, error } = await supabase.rpc('arat_customer_quote_decide', {
    p_quote_id: input.quoteId,
    p_decision: input.decision,
    p_reason: input.reason ?? null,
    p_text: input.text || null,
  });
  if (error) throw new ToolError('CONFLICT', error.message);
  const result = z.object({
    ok: z.literal(true),
    inquiry_id: idSchema,
    request_id: idSchema.nullable().optional(),
  }).parse(data);
  revalidatePath(`/customer/inquiries/${result.inquiry_id}`);
  revalidatePath(`/customer/quotes/${result.inquiry_id}`);
  revalidatePath('/customer');
  revalidatePath('/quotes');
  revalidatePath('/quotes/revisions');
  revalidatePath('/notifications');
  return { ok: true, requestId: result.request_id ?? undefined };
}

export async function acceptCustomerQuoteAction(quoteId: string) {
  try {
    return await recordCustomerQuoteDecision({ quoteId: idSchema.parse(quoteId), decision: 'accept' });
  } catch (error) { fail(error); }
}

export async function rejectCustomerQuoteAction(input: { quoteId: string; reason?: string }) {
  try {
    const parsed = z.object({ quoteId: idSchema, reason: z.string().trim().max(2000).optional() }).parse(input);
    return await recordCustomerQuoteDecision({ quoteId: parsed.quoteId, decision: 'reject', text: parsed.reason });
  } catch (error) { fail(error); }
}

export async function requestCustomerQuoteRevisionAction(input: {
  quoteId: string;
  reason: 'price' | 'quantity' | 'delivery_time' | 'product_specification' | 'payment_terms' | 'other';
  freeText?: string;
}) {
  try {
    const parsed = z.object({
      quoteId: idSchema,
      reason: z.enum(['price','quantity','delivery_time','product_specification','payment_terms','other']),
      freeText: z.string().trim().max(2000).optional(),
    }).parse(input);
    return await recordCustomerQuoteDecision({
      quoteId: parsed.quoteId, decision: 'revision', reason: parsed.reason, text: parsed.freeText,
    });
  } catch (error) { fail(error); }
}


export async function reviewCustomerQuoteRevisionAction(input: {
  requestId: string;
  decision: 'approve' | 'reject';
}) {
  try {
    const parsed = z.object({ requestId: idSchema, decision: z.enum(['approve','reject']) }).parse(input);
    const { supabase } = await requireAdmin();
    const { data, error } = await supabase.rpc('arat_admin_quote_revision_review', {
      p_request_id: parsed.requestId, p_decision: parsed.decision,
    });
    if (error) throw new ToolError('CONFLICT', error.message);
    const result = z.object({
      ok: z.literal(true), decision: z.enum(['approved','rejected']), inquiry_id: idSchema,
      new_quote_id: idSchema.nullable().optional(), reference: z.string().nullable().optional(),
    }).parse(data);
    revalidatePath('/quotes/revisions'); revalidatePath('/quotes');
    revalidatePath('/notifications'); revalidatePath('/inquiries');
    revalidatePath(`/customer/inquiries/${result.inquiry_id}`);
    revalidatePath(`/customer/quotes/${result.inquiry_id}`);
    if (result.new_quote_id) revalidatePath(`/quotes/${result.new_quote_id}`);
    return { ok: true, decision: result.decision, newQuoteId: result.new_quote_id ?? undefined, reference: result.reference ?? undefined };
  } catch (error) { fail(error); }
}


export async function updateCustomerQuoteItemQuantityAction(itemId: string, quantity: number) {
  try {
    const parsed = z.object({ itemId: idSchema, quantity: z.number().positive().finite() }).parse({ itemId, quantity });
    const { supabase } = await requireAdmin();
    const { data: item, error } = await supabase.from('customer_quote_items').select('id,customer_quote_id,quantity,price_status').eq('id',parsed.itemId).single();
    if (error || !item) throw new ToolError('NOT_FOUND','Quote item not found');
    const { data: quote } = await supabase.from('customer_quotes').select('id,status').eq('id',item.customer_quote_id).single();
    if (!quote || !['draft','pending_approval'].includes(quote.status)) throw new ToolError('CONFLICT','Only editable quotes can be changed');
    if(Number(item.quantity)===parsed.quantity)return {ok:true,quantity:Number(item.quantity),priceStatus:String(item.price_status)};
    const { data:updated,error:updateError } = await supabase.from('customer_quote_items').update({ quantity: parsed.quantity, price_status:'suggested' }).eq('id',item.id).select('quantity,price_status').single();
    if (updateError||!updated) throw new ToolError('CONFLICT','Quantity could not be updated');
    revalidatePath('/quotes'); revalidatePath('/quotes/'+quote.id);
    return {ok:true,quantity:Number(updated.quantity),priceStatus:String(updated.price_status)};
  } catch(error) { fail(error); }
}

export async function updateCustomerQuoteDetailsAction(input: {
  quoteId: string;
  subject?: string;
  body?: string;
  validUntil?: string;
}) {
  try {
    const parsed = z.object({
      quoteId:idSchema,
      subject:z.string().trim().max(200).optional(),
      body:z.string().trim().max(10000).optional(),
      validUntil: optionalIsoDate,
    }).parse(input);
    const { supabase } = await requireAdmin();
    const { data: quote } = await supabase.from('customer_quotes').select('id,status').eq('id',parsed.quoteId).single();
    if (!quote) throw new ToolError('NOT_FOUND','Customer quote not found');
    if (!['draft','pending_approval'].includes(quote.status)) throw new ToolError('CONFLICT','Only editable quotes can be changed');
    const { error } = await supabase.from('customer_quotes').update({
      subject: parsed.subject || null,
      body: parsed.body || null,
      valid_until: parsed.validUntil || null,
    }).eq('id',quote.id);
    if (error) throw new ToolError('CONFLICT','Quote details could not be updated');
    revalidatePath('/quotes'); revalidatePath('/quotes/'+quote.id);
    return {ok:true};
  } catch(error) { fail(error); }
}

export async function selectCustomerQuoteOfferAction(itemId: string) {
  const id = idSchema.parse(itemId);
  await requireAdmin();
  const supabase = createSupabaseAdminClient();
  const { data: item, error: readError } = await supabase.from('customer_quote_items').select('customer_quote_id').eq('id', id).single();
  if (readError || !item) throw new ToolError('NOT_FOUND', 'Offer not found');
  const { error } = await supabase.rpc('select_customer_quote_offer', { p_item_id: id });
  if (error) throw new ToolError('CONFLICT', error.message);
  revalidatePath('/quotes');
  revalidatePath('/quotes/' + item.customer_quote_id);
  return { ok: true };
}

export async function confirmCustomerQuoteItemPriceAction(itemId: string, unitPrice: number, options?: { deliveryText?: string; markupPercent?: number }) {
  try {
    const parsed = idSchema.parse(itemId);
    const fields = z.object({ deliveryText: z.string().trim().max(1200).optional(), markupPercent: z.number().finite().nonnegative().optional() }).parse(options ?? {});
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new ToolError('VALIDATION', 'Customer price must be a non-negative number');
    const { supabase } = await requireAdmin();
    const { data: item, error: itemError } = await supabase
      .from('customer_quote_items')
      .select('id,customer_quote_id,unit_price,price_status,supplier_cost,supplier_currency,exchange_rate_id,price_calculation')
      .eq('id', parsed)
      .single();
    if (itemError || !item) throw new ToolError('NOT_FOUND', 'Quote item not found');

    const { data: quote, error: quoteError } = await supabase
      .from('customer_quotes')
      .select('id,status,currency')
      .eq('id', item.customer_quote_id)
      .single();
    if (quoteError || !quote) throw new ToolError('NOT_FOUND', 'Customer quote not found');
    if (!['draft', 'pending_approval'].includes(quote.status)) {
      throw new ToolError('CONFLICT', 'Only Draft or Pending Approval quotes can have their prices edited');
    }

    const calculation = item.price_calculation ?? {};
    const exchangeRate = item.supplier_currency === quote.currency ? 1 : item.exchange_rate_id ? Number(calculation.exchange_rate) : 0;
    if (fields.markupPercent != null) {
      const expected = Math.round(Number(item.supplier_cost) * exchangeRate * (1 + fields.markupPercent / 100) * 100) / 100;
      if (item.supplier_cost == null || exchangeRate <= 0 || expected !== unitPrice) {
        throw new ToolError('VALIDATION', 'Review the supplier cost and conversion rate before applying a markup.');
      }
    }
    const { data, error } = await supabase
      .from('customer_quote_items')
      .update({
        unit_price: unitPrice, price_status: 'admin_confirmed',
        ...(fields.deliveryText === undefined ? {} : { delivery_text: fields.deliveryText || null }),
        price_calculation: { ...calculation, admin_markup_percent: fields.markupPercent ?? null },
      })
      .eq('id', parsed)
      .select('id,customer_quote_id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Quote item price could not be confirmed');

    await supabase.from('audit_logs').insert({
      actor_type: 'admin',
      action: 'customer_quote_item_price_confirmed',
      record_type: 'customer_quote_item',
      record_id: item.id,
      before_data: { unit_price: item.unit_price, price_status: item.price_status },
      after_data: { unit_price: unitPrice, price_status: 'admin_confirmed' },
      metadata: { customer_quote_id: item.customer_quote_id },
    });

    revalidatePath('/quotes');
    revalidatePath('/inquiries');
    return { ok: true, quoteId: data.customer_quote_id };
  } catch (error) {
    fail(error);
  }
}

function confirmedQuoteSelection<T extends { is_selected: boolean; price_status: string; price_calculation: Record<string, unknown> | null }>(items: T[]) {
  const selected = items.filter((item) => item.is_selected);
  const ref = (item: T) => typeof item.price_calculation?.source_ref === 'string' ? item.price_calculation.source_ref : '';
  const groups = new Set(items.map(ref).filter(Boolean));
  if (!selected.length || [...groups].some((group) => selected.filter((item) => ref(item) === group).length !== 1)) {
    throw new ToolError('APPROVAL_REQUIRED', 'Select one supplier offer for each quoted item.');
  }
  if (selected.some((item) => item.price_status !== 'admin_confirmed')) {
    throw new ToolError('APPROVAL_REQUIRED', 'Confirm every selected selling price.');
  }
  return selected;
}

export async function requestQuoteApprovalAction(quoteId: string) {
  try {
    const parsed = idSchema.parse(quoteId);
    const { supabase } = await requireAdmin();
    const { data: pendingItems, error: itemError } = await supabase
      .from('customer_quote_items')
      .select('id,price_status,is_selected,price_calculation')
      .eq('customer_quote_id', parsed);

    if (itemError) throw new ToolError('TRANSIENT', itemError.message);
    confirmedQuoteSelection(pendingItems ?? []);

    const { data, error } = await supabase.from('customer_quotes')
      .update({ status: 'pending_approval' })
      .eq('id', parsed)
      .eq('status', 'draft')
      .select('id,inquiry_id')
      .single();

    if (error || !data) throw new ToolError('CONFLICT', 'Quote is not in Draft state');
    revalidatePath('/quotes');
    revalidatePath(`/inquiries/${data.inquiry_id}`);
    return { ok: true };
  } catch (error) {
    fail(error);
  }
}


function escapeHtml(value: string | number | null | undefined) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export async function approveCustomerQuoteAction(quoteId: string) {
  try {
    const parsed = idSchema.parse(quoteId);
    const { supabase, user } = await requireAdmin();

    const { data: quote, error: quoteError } = await supabase
      .from('customer_quotes')
      .select('id,inquiry_id,reference,display_reference,revision_number,status,currency,valid_until,subject,body,customer_id,updated_at')
      .eq('id', parsed)
      .single();

    if (quoteError || !quote) throw new ToolError('NOT_FOUND', 'Customer quote not found');
    if (quote.status !== 'pending_approval') throw new ToolError('CONFLICT', 'Quote is not awaiting approval');
    if(quote.valid_until&&quote.valid_until<new Date().toISOString().slice(0,10))throw new ToolError('VALIDATION','Update the expired quotation validity before sending.');

    const { data: allItems, error: itemError } = await supabase
      .from('customer_quote_items')
      .select('id,description,model,delivery_text,product_id,quantity,unit_price,total,price_status,is_selected,price_calculation,supplier_products(product_name,model_part_number)')
      .eq('customer_quote_id', parsed)
      .order('created_at', { ascending: true });

    if (itemError) throw new ToolError('TRANSIENT', itemError.message);
    const pendingItems = confirmedQuoteSelection(allItems ?? []);
    if (pendingItems.some((item) => item.unit_price==null || !Number.isFinite(Number(item.unit_price)) || Number(item.unit_price)<0 || !Number.isFinite(Number(item.quantity)) || Number(item.quantity)<=0)) {
      throw new ToolError('APPROVAL_REQUIRED', 'Every customer quote item price must be confirmed by Admin');
    }

    const { data: customer, error: customerError } = await supabase
      .from('customers')
      .select('id,email,name,company_name,user_id')
      .eq('id', quote.customer_id)
      .single();

    if (customerError || !customer?.email) {
      throw new ToolError('VALIDATION', 'Customer email is not configured');
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL;
    const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
    if (!appUrl || !from) {
      throw new ToolError('VALIDATION', 'Email sending is not configured for this environment. Configure the sender address and email service before sending.');
    }

    const adminSupabase = createSupabaseAdminClient();
    const idempotencyKey = `customer-quote-${quote.id}-r${quote.revision_number}`;

    const { data: previousSend, error: previousSendError } = await adminSupabase
      .from('communications')
      .select('id,provider_message_id,thread_id,sent_at')
      .eq('quote_id', quote.id)
      .eq('direction', 'outgoing')
      .eq('channel', 'email')
      .contains('metadata', { type: 'customer_quote', quote_id: quote.id })
      .limit(1)
      .maybeSingle();

    if (previousSendError) throw new ToolError('TRANSIENT', previousSendError.message);
    if (previousSend?.provider_message_id) {
      throw new ToolError('CONFLICT', 'This customer quote has already been sent');
    }

    const customerName = customer.company_name || customer.name || 'Customer';
    const quoteUrl = `${appUrl.replace(/\/$/, '')}/customer/quotes/${quote.inquiry_id}?revision=${quote.id}`;
    const reference = quoteDisplayReference(quote.reference, quote.display_reference);
    const subject = quote.subject?.trim() || `Quotation ${reference}`;
    const defaultBody = `Dear ${customerName},\n\nThank you for your inquiry. Please find our quotation attached.\n\nKind regards,\nPurchase Department`;
    const savedBody = quote.body?.trim();
    const message = savedBody && !savedBody.includes('This quotation is a draft and requires Admin price confirmation and approval before it can be sent.')
      ? savedBody : defaultBody;
    const lines = pendingItems.map((item) => {
      const product = Array.isArray(item.supplier_products) ? item.supplier_products[0] : item.supplier_products;
      return {
        product: item.description || product?.product_name || item.model || product?.model_part_number || 'Quoted item',
        model: item.model || product?.model_part_number,
        quantity: Number(item.quantity),
        unitPrice: Number(item.unit_price),
        total: Number(item.quantity) * Number(item.unit_price),
        delivery: item.delivery_text,
      };
    });
    const currency = quote.currency;
    const money = (amount: number) => amount.toFixed(2) + ' ' + currency;
    const grandTotal = lines.reduce((sum, item) => sum + item.total, 0);
    const rows = lines.map((line) => `<tr>
        <td style="padding:10px;border-bottom:1px solid #e5e7eb">${escapeHtml(line.product)}${line.model && line.model !== line.product ? '<br />' + escapeHtml(line.model) : ''}
          ${line.delivery ? '<br />' + escapeHtml(line.delivery).replaceAll('\n', '<br />') : ''}</td>
        <td style="padding:10px;text-align:right">${line.quantity}</td>
        <td style="padding:10px;text-align:right">${escapeHtml(money(line.unitPrice))}</td>
        <td style="padding:10px;text-align:right">${escapeHtml(money(line.total))}</td>
      </tr>`).join('');
    const html = `<!doctype html><html><body style="margin:0;background:#f7f8fa;font-family:Arial,sans-serif;color:#17202a;line-height:1.6">
      <div style="max-width:720px;margin:auto;padding:28px;background:#fff">
        <h2>Quotation ${escapeHtml(reference)}</h2>
        <p>${escapeHtml(message).replaceAll('\n', '<br />')}</p>
        <table style="width:100%;border-collapse:collapse" cellpadding="6">
          <thead><tr><th align="left">Item</th><th align="right">Qty</th><th align="right">Unit price</th><th align="right">Total</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <p><strong>Total ${escapeHtml(money(grandTotal))}</strong></p>
        ${quote.valid_until ? '<p>Valid until ' + escapeHtml(quote.valid_until) + '</p>' : ''}
        <p><a href="${escapeHtml(quoteUrl)}" style="display:inline-block;padding:9px 14px;background:#23485d;color:#fff;text-decoration:none;border-radius:6px">View quotation in ARAT</a></p>
      </div></body></html>`;
    const text = [
      message, '', ...lines.map((line) => [line.product, line.model !== line.product ? line.model : '', `Qty ${line.quantity}`,
        money(line.unitPrice) + ' each', money(line.total), line.delivery].filter(Boolean).join(' · ')),
      '', 'Total ' + money(grandTotal), quote.valid_until ? 'Valid until ' + quote.valid_until : '', '', quoteUrl,
    ].join('\n');
    const attachment = await buildQuotePdf({ reference, customer: customerName, currency, validUntil: quote.valid_until, preparedAt: quote.updated_at, lines });

    const provider = getEmailProvider();
    const result = await provider.send({
      from,
      to: [customer.email],
      subject,
      html,
      text,
      attachments: [{ fileName: 'Quotation-' + reference.replace(/[^a-zA-Z0-9._-]/g, '-') + '.pdf', mimeType: 'application/pdf', content: attachment }],
      idempotencyKey,
      inquiryId: quote.inquiry_id,
    });

    const { error: communicationError } = await adminSupabase.from('communications').insert({
      inquiry_id: quote.inquiry_id,
      customer_id: quote.customer_id,
      quote_id: quote.id,
      direction: 'outgoing',
      channel: 'email',
      provider_message_id: result.providerMessageId,
      thread_id: result.threadId ?? null,
      subject,
      body: text,
      sent_at: result.sentAt,
      metadata: {
        type: 'customer_quote',
        quote_id: quote.id,
        reference: quote.reference,
        revision_number: quote.revision_number,
        currency: quote.currency,
        item_count: pendingItems.length,
      },
    });

    if (communicationError) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: quote.inquiry_id,
        agent_id: 'orchestrator',
        alert_type: 'CUSTOMER_QUOTE_EMAIL_LOG_CONFLICT',
        message: `Customer quote email was accepted by the provider but could not be recorded. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'Email was sent, but could not be recorded. Check the quote before retrying.');
    }

    const { data: updatedQuote, error: updateError } = await adminSupabase
      .from('customer_quotes')
      .update({
        status: 'sent',
        approved_by: user.id,
        approved_at: new Date().toISOString(),
        sent_at: result.sentAt,
      })
      .eq('id', quote.id)
      .eq('status', 'pending_approval')
      .select('id,inquiry_id')
      .single();

    if (updateError || !updatedQuote) {
      await adminSupabase.from('ai_alerts').insert({
        inquiry_id: quote.inquiry_id,
        agent_id: 'orchestrator',
        alert_type: 'CUSTOMER_QUOTE_EMAIL_STATE_CONFLICT',
        message: `Customer quote email was accepted and recorded, but quote state could not be changed to Sent. Provider message: ${result.providerMessageId}`,
        priority: 'urgent',
      });
      throw new ToolError('CONFLICT', 'Email was sent and recorded, but quote state could not be updated. Check the quote.');
    }

    await adminSupabase.from('audit_logs').insert({
      actor_type: 'admin',
      actor_user_id: user.id,
      action: 'customer_quote_approved_and_sent',
      record_type: 'customer_quote',
      record_id: quote.id,
      before_data: { status: quote.status },
      after_data: { status: 'sent', sent_at: result.sentAt },
      metadata: { provider_message_id: result.providerMessageId, recipient: customer.email },
    });

    await adminSupabase.from('timeline_events').insert({
      inquiry_id: quote.inquiry_id,
      event_type: 'customer_quote_sent',
      visibility: 'customer',
      actor_type: 'admin',
      actor_user_id: user.id,
      metadata: { quote_id: quote.id, reference: quote.reference },
    });

    if (customer.user_id) {
      await adminSupabase.from('notifications').insert({
        user_id: customer.user_id,
        category: 'customer',
        priority: 'normal',
        title: 'Quotation sent',
        message: `Quotation ${quote.reference} has been sent.`,
        record_type: 'customer_quote',
        record_id: quote.id,
        action_url: quoteUrl,
      });
    }

    revalidatePath('/quotes');
    revalidatePath(`/quotes/${quote.id}`);
    revalidatePath(`/inquiries/${quote.inquiry_id}`);
    revalidatePath(`/customer/inquiries/${quote.inquiry_id}`);
    return { ok: true, providerMessageId: result.providerMessageId };
  } catch (error) {
    fail(error);
  }
}

export async function reviewSupplierIdentityAction(input: { supplierId: string; legalName: string; country: string; sourceUrl: string }) {
  try {
    const parsed = z.object({ supplierId:idSchema, legalName:z.string().trim().min(2).max(160),
      country:z.string().trim().max(120), sourceUrl:z.url().max(2000) }).parse(input);
    const issue = supplierNameIssue(parsed.legalName);
    if (issue) throw new ToolError('VALIDATION',issue);
    const { supabase } = await requireAdmin();
    const { error } = await supabase.rpc('arat_review_supplier_identity', {
      p_supplier_id:parsed.supplierId,p_name:parsed.legalName,p_country:parsed.country,p_source_url:parsed.sourceUrl,
    });
    if (error) throw new ToolError('CONFLICT',error.message);
    revalidatePath('/suppliers');
    return {ok:true};
  } catch (error) { fail(error); }
}
