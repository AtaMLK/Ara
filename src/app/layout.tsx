import type { ReactNode } from 'react';
import './globals.css';
import { cookies } from 'next/headers';
import { LanguageProvider, LanguageToggle, T } from '@/components/language';
import { localeCookie, validLocale } from '@/lib/i18n/translate';
import Link from 'next/link';
import PageBackButton from '@/components/PageBackButton';
import AdminAttention from '@/components/AdminAttention';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import SignOutButton from '@/components/SignOutButton';
import ThemeToggle from '@/components/ThemeToggle';

const links=[['/','Dashboard'],['/inquiries','Inquiries'],['/suppliers','Suppliers'],['/rfqs','RFQs'],['/quotes','Quotes'],['/quotes/revisions','Quote Revisions'],['/customers','Customers'],['/notifications','Notifications'],['/processing','Processing'],['/settings','Settings']];

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = validLocale((await cookies()).get(localeCookie)?.value);
  const supabase = await createSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  let isAdmin = false;
  if (user) {
    const { data: profile } = await supabase.from('profiles').select('role,status').eq('user_id', user.id).single();
    isAdmin = profile?.role === 'admin' && profile.status === 'active';
  }

  return (
    <html lang={locale}>
      <body>
      <LanguageProvider initialLocale={locale}>
        {isAdmin ? (
          <div className="admin-layout">
            <details className="admin-mobile-navigation">
              <summary><T>ARAT · Admin menu</T></summary>
              <nav className="nav" aria-label="Admin navigation">{links.map(([href,label]) => <Link key={href} href={href}><T>{label}</T>{href==='/inquiries'&&<> <AdminAttention mode="inquiries" /></>}</Link>)}</nav>
              <div className="sidebar-footer"><LanguageToggle /><ThemeToggle /><SignOutButton /></div>
            </details>
            <aside className="sidebar"><div className="brand-row"><div><div className="brand">ARAT</div><div className="eyebrow"><T>ADMIN</T></div></div></div><nav className="nav">{links.map(([href,label])=><Link key={href} href={href}><T>{label}</T>{href==='/inquiries'&&<> <AdminAttention mode="inquiries" /></>}</Link>)}</nav><div className="sidebar-footer"><LanguageToggle /><ThemeToggle /><SignOutButton /></div></aside>
            <main className="main"><AdminAttention /><PageBackButton />{children}</main>
          </div>
        ) : children}
      </LanguageProvider>
      </body>
    </html>
  );
}
