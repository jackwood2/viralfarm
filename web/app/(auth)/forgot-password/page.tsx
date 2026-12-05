import Link from 'next/link';
import { ForgotForm } from '@/components/AuthForms';

export default function ForgotPasswordPage() {
  return (
    <main>
      <h1>Forgot your password?</h1>
      <div className="card"><ForgotForm /></div>
      <p><Link href="/sign-in">Back to sign in</Link></p>
    </main>
  );
}
