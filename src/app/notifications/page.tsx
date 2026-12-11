import { T } from '@/components/language';
import Link from 'next/link';
import NotificationLink from '@/components/NotificationLink';
import AdminAttention from '@/components/AdminAttention';
import { notificationHref } from '@/lib/notifications';
import { listNotifications,listAttentionRecords } from '@/lib/data/admin';

function label(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export default async function NotificationsPage({searchParams}:{searchParams:Promise<{view?:string;inquiry?:string}>}) {
  const {view,inquiry}=await searchParams;
  const items = view==='alerts'||view==='tasks'?await listAttentionRecords(view,inquiry):await listNotifications(true);

  return (
    <>
      <header className="topbar">
        <div><div className="eyebrow"><T>ADMIN</T></div><h1 className="title"><T>Notifications</T></h1><div className="muted"><T>Approvals, tasks and AI alerts</T></div></div>
      </header>

      <AdminAttention mode="center" />
      <nav className="notification-tabs"><Link href="/notifications"><T>Notifications</T></Link><Link href="/notifications?view=alerts">Open AI alerts</Link><Link href="/notifications?view=tasks">Open tasks</Link></nav>
      <section className="section">
        <div className="table">
          <div className="row header"><div><T>Notification</T></div><div><T>Category</T></div><div><T>Priority</T></div><div><T>Created</T></div></div>
          {items.length === 0 ? <div className="empty">No notifications yet.</div> : items.map((item) => (
            <div className={`row notification-row ${!view&&!item.read_at?'is-unread':''}`} key={item.id}>
              <div>{!view&&!item.read_at?<NotificationLink id={item.id} href={notificationHref(item.action_url)}><strong>{item.title}</strong> <span className="badge">Unread</span></NotificationLink>:<Link href={notificationHref(item.action_url)}><strong>{item.title}</strong></Link>}<div className="muted">{item.message}</div></div>
              <div><span className="badge">{label(item.category)}</span></div>
              <div><span className="badge">{label(item.priority)}</span></div>
              <div>{new Date(item.created_at).toLocaleDateString('en-GB')}</div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
