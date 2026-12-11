'use client';

import { DateText, T } from '@/components/language';
import {displayText} from '@/lib/ui/display-text';

import { useState } from 'react';
import {useRouter} from 'next/navigation';
import { approveClarificationAction, sendClarificationAction, continueInquiryWorkflowAction, startInquiryWorkflowAction } from '@/app/actions';

function label(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function WorkflowPanel({ inquiryId, status, executions, alerts, clarifications, researchCases, candidates = [], savedResults = [] }: {
  inquiryId: string;
  status: string;
  executions: Array<{ id: string; task_key: string; agent_id: string; status: string; attempt_count: number; error_code: string | null; error_message: string | null; created_at: string }>;
  alerts: Array<{ id: string; alert_type: string; message: string; priority: string; created_at: string }>;
  clarifications: Array<{ id: string; requirement_id: string | null; question: string; answer?: string | null; status: string; created_at: string; sent_at?: string | null; answered_at?: string | null; reminder_at?: string | null; can_remind?: boolean }>;
  researchCases: Array<{ id: string; status: string; created_at: string; completed_at?: string | null }>;
  candidates?: Array<{ id: string; proposed_name: string; proposed_website: string | null; status: string }>;
  savedResults?: Array<{ url: string; name: string }>;
}) {
  const router=useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const canStart = !['converted', 'closed'].includes(status);
  const latestExecution = executions.find((item) => ['running', 'queued', 'failed'].includes(item.status)) ?? executions[0];
  const actionLabel = status === 'processing' ? 'Start workflow' : status === 'clarification_required' || status === 'researching' ? 'Continue workflow' : 'Run workflow';

  async function approveClarification(id: string) {
    setBusy(true);
    setError('');
    try {
      const result = await approveClarificationAction({ inquiryId, clarificationId: id });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed');
    } finally {
      setBusy(false);
    }
  }

  async function sendClarification(id: string, reminder = false) {
    setBusy(true);
    setError('');
    try {
      await sendClarificationAction({ inquiryId, clarificationId: id, reminder });
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Send failed');
    } finally {
      setBusy(false);
    }
  }

  async function run() {
    setBusy(true);
    setError('');
    try {
      if (status === 'processing') await startInquiryWorkflowAction(inquiryId);
      else {
        const result = await continueInquiryWorkflowAction(inquiryId);
        if (!result.ok) setError(result.error);
      }
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Workflow action failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section workflow-panel">
      <div className="section-head">
        <div>
          <div className="eyebrow"><T>WORKFLOW</T></div>
          <h2><T>Procurement Workflow</T></h2>
        </div>
        {canStart && <button className="button" onClick={run} disabled={busy}><T>{busy ? 'Running…' : actionLabel}</T></button>}
      </div>

      <div className="workflow-grid">
        <div className="detail-card">
          <strong><T>Current stage</T></strong>
          <div className="workflow-stage"><T>{label(status)}</T></div>
          <div className="muted"><T>The runner only advances through verified gates. It never invents research or sends email without approval.</T></div>
        </div>
        <div className="detail-card">
          <strong><T>Latest execution</T></strong>
          {latestExecution ? <>
            <div><T>{label(latestExecution.agent_id)}</T> · <T>{label(latestExecution.status)}</T></div>
            <div className="muted"><T>Attempts</T> · {latestExecution.attempt_count}</div>
            {latestExecution.status !== 'succeeded' && latestExecution.error_message && <div className="muted"><T>{displayText(latestExecution.error_message)}</T></div>}
          </> : <div className="muted"><T>No workflow execution yet.</T></div>}
        </div>
      </div>

      {error && <div className="error-inline"><T>{displayText(error)}</T></div>}

      {clarifications.length > 0 && <div className="detail-card">
        <strong><T>Clarifications</T></strong>
        <div className="list">
          {clarifications.slice(0, 5).map((item) => <div className="list-item" key={item.id}>
            <div><strong><T>{label(item.status)}</T></strong><div className="muted">{item.question}</div>{item.answer && <div><strong><T>Customer reply</T></strong><div style={{ whiteSpace: 'pre-wrap' }}>{item.answer}</div></div>}</div>{item.status === 'draft' && <button className="inline-button" onClick={() => approveClarification(item.id)} disabled={busy}><T>Approve</T></button>}
            {item.status === 'sent' && item.sent_at && !item.answered_at && <div role="status" className="muted">
              <T>Email sent to customer</T> · <DateText value={item.sent_at} format="date" /> · <T>Awaiting reply</T>
              {item.reminder_at ? <div><T>Reminder sent.</T></div>
                : item.can_remind ? <div><button className="inline-button" onClick={() => sendClarification(item.id, true)} disabled={busy}><T>Send reminder email</T></button></div>
                : <div><T>Reminder available 3 days after sending.</T></div>}
            </div>}
            {item.status === 'pending_approval' && <button className="inline-button" onClick={() => sendClarification(item.id)} disabled={busy}><T>Send to customer</T></button>}
          </div>)}
        </div>
      </div>}

      {researchCases.length > 0 && <div className="detail-card">
        <strong><T>Research</T></strong>
        <div className="muted"><T>Latest case</T> · <T>{label(researchCases[0].status)}</T> · <DateText value={researchCases[0].completed_at ?? researchCases[0].created_at} /></div>
        {candidates.length > 0 && <><strong><T>Supplier candidates</T></strong><ul>{candidates.map(item => <li key={item.id}>{item.proposed_name} · <T>{label(item.status)}</T></li>)}</ul></>}
        {savedResults.length > 0 && <><strong><T>Saved part-number results</T></strong><ul>{savedResults.map(item => <li key={item.url}><a href={item.url} target="_blank" rel="noreferrer">{item.name}</a></li>)}</ul></>}
      </div>}

      {alerts.length > 0 && <div className="detail-card">
        <strong><T>Open AI Alerts</T></strong>
        <div className="list">
          {alerts.map((alert) => <div className="list-item" key={alert.id}>
            <div><strong><T>{label(alert.alert_type)}</T></strong><div className="muted"><T>{alert.message}</T></div></div>
            <span className="muted"><DateText value={alert.created_at} /> · <T>{label(alert.priority)}</T></span>
          </div>)}
        </div>
      </div>}
    </section>
  );
}
