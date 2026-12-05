import Link from 'next/link';
import { ResetForm, ForgotForm } from '@/components/AuthForms';
import { signedInUser } from '@/server/session';
import { MESSAGES } from '@/server/auth';

export const dynamic = 'force-dynamic';

// Reached from the emailed reset link, through /auth/callback, which signed the creator in for this.
export default async function ResetPasswordPage() {
  const user = await signedInUser();
  return (
    <main>
      <h1>Choose a new password</h1>
      {user ? (
        <div className="card"><ResetForm /></div>
      ) : (
        <div className="card">
          <p className="error" role="alert">{MESSAGES.linkInvalid}</p>
          <ForgotForm />
        </div>
      )}
      <p><Link href="/sign-in">Back to sign in</Link></p>
    </main>
  );
}
