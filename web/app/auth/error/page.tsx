import Link from 'next/link';
import { LinkError } from '@/components/LinkError';

export default async function AuthErrorPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const code = typeof q.code === 'string' ? q.code.slice(0, 60) : null;
  const forWhat = typeof q.for === 'string' ? q.for : null;
  return (
    <main>
      <h1>That link did not work</h1>
      <LinkError code={code} forWhat={forWhat} />
      <p><Link href="/sign-in">Back to sign in</Link></p>
    </main>
  );
}
