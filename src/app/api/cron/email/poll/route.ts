import { after, NextRequest, NextResponse } from 'next/server';
import { ToolError } from '@/lib/errors';
import { pollImapInbox } from '@/lib/email/imap-inbound';
import { processQueuedWorkflow } from '@/lib/ai/workflow';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function authorized(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return request.headers.get('authorization') === `Bearer ${secret}`;
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { supplierInquiries, ...result } = await pollImapInbox();
    if (supplierInquiries.length) after(async () => {
      const outcomes = await Promise.allSettled(supplierInquiries.map((inquiryId) => processQueuedWorkflow(5, inquiryId)));
      for (const outcome of outcomes) if (outcome.status === 'rejected') console.error('Supplier reply processing failed', outcome.reason);
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ToolError) {
      const status = error.code === 'VALIDATION' ? 400 : error.code === 'AUTHORIZATION' ? 401 : 500;
      return NextResponse.json({ error: error.message }, { status });
    }
    console.error('IMAP polling failed', error);
    return NextResponse.json({ error: 'IMAP polling failed' }, { status: 500 });
  }
}
