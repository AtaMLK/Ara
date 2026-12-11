import { T } from '@/components/language';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { createCustomerInquiryAction } from '@/app/actions';
import { requireCustomerAccess } from '@/lib/ai/guards';
import InquiryForm from './inquiry-form';

export const dynamic = 'force-dynamic';

async function submitInquiry(formData: FormData) {
  'use server';

  try {
    await requireCustomerAccess();
    if (!process.env.SUPABASE_SECRET_KEY && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return { error: 'Request submission is temporarily unavailable. Please contact support.' };
    }

    const result = await createCustomerInquiryAction({
      title: String(formData.get('title') ?? ''),
      description: String(formData.get('description') ?? ''),
      originalCustomerText: String(formData.get('originalCustomerText') ?? ''),
      priority: formData.get('priority') === 'urgent' ? 'urgent' : 'normal',
      files: formData.getAll('files').filter((value): value is File => value instanceof File && value.size > 0),
    });
    return { inquiryId: result.inquiryId };
  } catch (error) {
    if (error instanceof Error && error.message === 'Authentication required') {
      return { error: 'Your session has expired.', signIn: true };
    }
    if (error instanceof Error && ['Customer access required', 'Customer account is inactive'].includes(error.message)) {
      return { error: 'This account cannot submit procurement requests.', signIn: true };
    }
    console.error('Customer inquiry submission failed', error);
    return { error: 'Could not confirm submission. Check My Requests before trying again.' };
  }
}

export default async function NewCustomerInquiryPage() {
  try {
    await requireCustomerAccess();
  } catch (error) {
    if (error instanceof Error && error.message === 'Authentication required') redirect('/login');
    if (error instanceof Error && ['Customer access required', 'Customer account is inactive'].includes(error.message)) notFound();
    throw error;
  }

  return (
    <main className="portal-shell">
      <header className="topbar">
        <div>
          <Link className="back-icon-button" href="/customer" aria-label="Back to My Requests" title="Back to My Requests"><span aria-hidden="true">←</span></Link>
          <div className="eyebrow"><T>CUSTOMER PORTAL</T></div>
          <h1 className="title"><T>New procurement request</T></h1>
          <div className="muted">Tell us what you need. ARAT will analyze the request and ask for clarification if necessary.</div>
        </div>
      </header>
      <section className="detail-card inquiry-form-card">
        <InquiryForm submitAction={submitInquiry}>
          <label className="form-field"><span><T>Request title</T> <small><T>Optional</T></small></span><input name="title" maxLength={200} /></label>
          <label className="form-field"><span>What do you need? <small><T>Required</T></small></span><textarea name="originalCustomerText" required maxLength={20000} rows={9} placeholder="Describe the products, models, part numbers, quantities, specifications, delivery requirements, or anything else you know." /></label>
          <label className="form-field"><span><T>Attachments</T> <small><T>Optional · PDF, Excel, CSV, PNG, JPG, WEBP · max 10 MB each</T></small></span><input name="files" type="file" multiple accept=".pdf,.xlsx,.xls,.csv,.png,.jpg,.jpeg,.webp" /></label>
          <label className="form-field"><span><T>Additional notes</T> <small><T>Optional</T></small></span><textarea name="description" maxLength={5000} rows={4} placeholder="Anything else ARAT should know?" /></label>
          <label className="form-field"><span><T>Priority</T></span><select name="priority" defaultValue="normal"><option value="normal"><T>Normal</T></option><option value="urgent"><T>Urgent</T></option></select></label>
        </InquiryForm>
      </section>
    </main>
  );
}
