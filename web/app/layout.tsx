import './globals.css';
import type { ReactNode } from 'react';

export const metadata = { title: 'ViralFarm' };

// Every page is rendered per request: each carries the request's script nonce (proxy.ts: the content security policy),
// which a page built once ahead of time could not.
export const dynamic = 'force-dynamic';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
