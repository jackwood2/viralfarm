// REQ-PROD-83: the public landing page. A signed-out visitor at / is shown this page (proxy.ts rewrites / to here);
// "Log in" opens the app's sign-in page and "Start free" and the idea box open sign-up, so signing in works exactly as
// before. The markup, styles and script are ported from the design system prototype and kept inside the app's content
// security policy: no inline style, fonts served by the app (next/font), and the one script carries the request's nonce.
import { headers } from 'next/headers';
import Script from 'next/script';
import { Libre_Caslon_Text, Libre_Franklin } from 'next/font/google';
import { LANDING_MARKUP } from './markup';
import { LANDING_SCRIPT } from './script';
import './landing.css';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Clipwell' };

const franklin = Libre_Franklin({ subsets: ['latin'], variable: '--font-franklin', display: 'swap' });
const caslon = Libre_Caslon_Text({ subsets: ['latin'], weight: ['400', '700'], variable: '--font-caslon', display: 'swap' });

/** The nonce proxy.ts put in the request's content security policy, for the page's one script. */
async function scriptNonce(): Promise<string | undefined> {
  const policy = (await headers()).get('content-security-policy') ?? '';
  return /'nonce-([^']+)'/.exec(policy)?.[1];
}

export default async function LandingPage() {
  const nonce = await scriptNonce();
  return (
    <>
      <div className={`cw-landing ${franklin.variable} ${caslon.variable}`} dangerouslySetInnerHTML={{ __html: LANDING_MARKUP }} />
      <Script id="cw-landing" nonce={nonce} strategy="afterInteractive">
        {LANDING_SCRIPT}
      </Script>
    </>
  );
}
