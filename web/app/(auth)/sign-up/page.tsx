import Link from 'next/link';
import { SignUpForm } from '@/components/AuthForms';
import { GoogleButton } from '@/components/GoogleButton';
import { googleEnabled } from '@/server/supabase';
import { config } from '@/server/config';

export const dynamic = 'force-dynamic';

export default async function SignUpPage() {
  const c = config();
  return (
    <main>
      <h1>Create your ViralFarm account</h1>
      <div className="card"><SignUpForm /></div>
      <div className="card">
        <GoogleButton enabled={await googleEnabled()} supabaseUrl={c.supabaseUrl} publishableKey={c.publishableKey} next="/" />
      </div>
      <p>Already have an account? <Link href="/sign-in">Sign in</Link></p>
    </main>
  );
}
