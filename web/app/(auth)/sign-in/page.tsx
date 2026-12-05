import Link from 'next/link';
import { SignInForm } from '@/components/AuthForms';
import { GoogleButton } from '@/components/GoogleButton';
import { googleEnabled } from '@/server/supabase';
import { config } from '@/server/config';
import { safeNext } from '@/server/auth';

export const dynamic = 'force-dynamic';

export default async function SignInPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const next = safeNext(typeof q.next === 'string' ? q.next : '/');
  const c = config();
  return (
    <main>
      <h1>Sign in to ViralFarm</h1>
      <div className="card">
        <SignInForm next={next} />
        <p><Link href="/forgot-password">Forgot your password?</Link></p>
      </div>
      <div className="card">
        <GoogleButton enabled={await googleEnabled()} supabaseUrl={c.supabaseUrl} publishableKey={c.publishableKey} next={next} />
      </div>
      <p>No account yet? <Link href="/sign-up">Sign up</Link></p>
    </main>
  );
}
