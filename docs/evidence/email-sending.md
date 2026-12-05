# Email sending for Supabase Auth: Supabase custom SMTP, Resend, Postmark, Amazon SES, and the Google and Yahoo sender rules

Captured 2026-12-05 by the Source curator. Every fact gives its source, the date read
(2026-12-05 for all of them) and the words quoted from it. Nothing was signed up for, bought or
sent; no provider API was called and no key was used. Blogs by third parties and memory were not
used.

**The situation this answers.** Sign-up confirmation and password-reset emails are sent by
Supabase Auth. The built-in sender delivers only to the project's own team, so a custom SMTP
service must be connected before a real customer can sign up. The sender address will be on a
newly bought domain on the `.art` top-level domain (for example `noreply@<domain>`). Volume:
tens a day at first, growing to thousands a day.

**How the quotes were taken.**

- **Raw downloads** (`curl`, no login) of each provider's own pages. Where the provider publishes
  a Markdown copy it was used: Supabase's `…/page.md` copies listed in
  [supabase.com/llms.txt](https://supabase.com/llms.txt) and its knowledge base
  [sitemap](https://supabase.com/kb/sitemap.md); Resend's `…/page.md` copies listed in
  [resend.com/docs/llms.txt](https://resend.com/docs/llms.txt) (plus `llms-full.txt`, searched as a
  whole); Postmark's [pricing.txt](https://postmarkapp.com/pricing.txt); Amazon SES's `…/dg/*.md`
  copies of its Developer Guide. Other pages (Postmark support articles, AWS pricing and FAQ,
  Google and Yahoo) were downloaded as HTML with scripts and tags stripped; such a page can split
  one sentence across elements, so a quote from it joins pieces in the page's own order.
- Quotes are cut from that raw text, so they are verbatim, except that Markdown emphasis, link
  targets and escape backslashes are dropped. `…` marks words left out.
- Web search (restricted to the provider's own domain) was used only to find page addresses; no
  fact below rests on a search summary. One search with the read-only Supabase documentation
  search tool (`search_docs`) found the Production Checklist page.
- "Not found" means the pages read do not say it; it does not mean the thing does not exist.
- Rows marked **(our arithmetic)**, **(inference)** or **(our summary)** are ours, not the
  provider's.
- `docs/evidence/production-choices.md` §2.3 and §2.9 already quote Supabase's custom SMTP page
  (read the same day); §1 below re-reads it and adds what that file does not have.

---

## 1. Supabase

Sources (Markdown copies):
`SB-SMTP` = [Send emails with custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp);
`SB-TPL` = [Email templates](https://supabase.com/docs/guides/auth/auth-email-templates);
`SB-RATE` = [Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits);
`SB-RATECHG` = [Change Auth rate limits](https://supabase.com/docs/guides/auth/rate-limits/change);
`SB-GEN` = [General configuration](https://supabase.com/docs/guides/auth/general-configuration);
`SB-PROD` = [Production Checklist](https://supabase.com/docs/guides/deployment/going-into-prod);
`SB-KB` = [Not receiving Auth emails from the Supabase project](https://supabase.com/kb/troubleshooting/not-receiving-auth-emails-from-the-supabase-project-OFSNzw) (knowledge base, "Last updated: 2026-11-04");
`SB-CD` = [Custom Domains](https://supabase.com/docs/guides/platform/custom-domains);
`SB-CDUSE` = [Manage Custom Domain usage](https://supabase.com/docs/guides/platform/manage-your-usage/custom-domains).

### 1.1 Why custom SMTP is needed, and what it needs

| Fact | Source | Quoted words |
|---|---|---|
| Built-in sender: team only | SB-SMTP | "Unless you configure a custom SMTP server for your project, Supabase Auth will refuse to deliver messages to addresses that are not part of the project's team." "All other addresses will fail with the error message *Email address not authorized.*" |
| Built-in sender: rate | SB-SMTP; SB-PROD | SB-SMTP: "Currently this value is set to 2 messages per hour." SB-PROD: "As of 3 Sep 2024, this has been updated to 2 emails per hour. You can only change this with your own custom SMTP setup." |
| When it is needed | SB-SMTP | "If you're using Supabase Auth with the following configuration: Email and password accounts … You will need to set up a custom SMTP server to handle the delivery of messages to your users." |
| What to obtain from the service | SB-SMTP | "First you will need to choose a service, create an account (if you already do not have one) and obtain the SMTP server settings and credentials for your account. These include: the SMTP server host, port, user and password. You will also need to choose a default From address, usually something like `no-reply@example.com`." |
| **Services Supabase names** (the list, in its order) | SB-SMTP | "A non-exhaustive list of services that work with Supabase Auth is: Resend; AWS SES; Postmark; Twilio SendGrid; ZeptoMail; Brevo". |
| Services named on the Production Checklist | SB-PROD | "You can grab SMTP credentials from any major email provider such as SendGrid, AWS SES, etc." |
| Recommendation | SB-PROD; SB-KB | SB-PROD: "Use your own SMTP credentials so that you have full control over the deliverability of your transactional auth emails". SB-KB: "**We strongly recommend configuring your own custom SMTP provider** in your projects". Supabase does not recommend one service over another on the pages read. |
| Integrations Supabase itself offers for email | — | Not found. Supabase's [Partner Catalog](https://supabase.com/docs/guides/integrations/partner-catalog) page names no email service. Resend describes an integration on its own side (§2.2). |

### 1.2 Where in the dashboard, and the fields

| Fact | Source | Quoted words |
|---|---|---|
| Dashboard page | SB-SMTP; SB-PROD; SB-GEN | SB-SMTP: "head to the Authentication settings page to enable and configure custom SMTP" (link `…/project/_/auth/smtp`). SB-PROD: "in the **Authentication > Emails > SMTP Settings** section of the dashboard." SB-GEN: "Custom SMTP to configure how emails are sent." |
| The fields, by their Management API names | SB-SMTP | `PATCH https://api.supabase.com/v1/projects/$PROJECT_REF/config/auth` with `"smtp_admin_email": "no-reply@example.com"`, `"smtp_host": "smtp.example.com"`, `"smtp_port": "587"`, `"smtp_user": "your-smtp-user"`, `"smtp_pass": "your-smtp-password"`, `"smtp_sender_name": "Your App Name"` (the same call also sets `"external_email_enabled": true`, `"mailer_secure_email_change_enabled": true`, `"mailer_autoconfirm": false`). |
| The fields, by their dashboard labels | — (Postmark's page, PM-SB in §3) | Supabase's own pages read do not list the dashboard labels. Postmark's guide gives them: "Toggle on Enable Custom SMTP"; "Sender email: Your verified Postmark sender address"; "Sender name: The name you want to appear in the "From" field"; "Host"; "Port number: 587"; "Username"; "Password"; "Minimum interval between emails being sent: Leave as default or adjust based on your needs". Resend's guide (RS-SBSMTP in §2): "Add your Sender email and name (these are required fields)." |
| The rate limit after enabling | SB-SMTP; SB-PROD | SB-SMTP: "Once you save these settings, your project's Auth server will send messages to all addresses. To protect the reputation of your newly set up service a low rate-limit of 30 messages per hour is imposed. To adjust this to an acceptable value for your use case head to the Rate Limits configuration page." SB-PROD: "The default rate limit for auth emails when using a custom SMTP provider is *30 new users per hour*. If you are doing a major public announcement, you will likely require more than this." |
| How it is raised | SB-RATECHG; SB-RATE | SB-RATECHG: "In your project, open **Authentication** > **Rate Limits** and change the limits you need." By API: `"rate_limit_email_sent": 10` in the same `PATCH …/config/auth` call. SB-RATE: "Emails sent by Supabase Auth \| All email-sending Auth endpoints \| Project \| Custom SMTP or Send Email hook \| 2 emails per hour with the built-in email provider. You can configure this limit when you use custom SMTP or the Send Email hook." |
| The error when a limit is hit | SB-RATE | "Check this page when Supabase Auth returns any of the following: A `429 Too Many Requests` status code; An `over_request_rate_limit`, `over_email_send_rate_limit`, or `over_sms_send_rate_limit` error code". |
| Other limits that touch these emails | SB-RATE | "Password reset request \| `/auth/v1/recover` \| User \| Yes \| Defaults to a 60 seconds window before a new request is allowed for the same user." "Sign-ups and sign-ins … Defaults to 30 requests per 5 minutes, with bursts up to 30 requests." |
| Custom SMTP on the Free plan | production-choices.md §2.3 (pricing page) | "Custom SMTP server \| Included in \| free". |

### 1.3 Templates, sender name and address, "Confirm email"

| Fact | Source | Quoted words |
|---|---|---|
| Which emails exist | SB-TPL | "Authentication emails: Confirm sign up; Invite user; Magic link or OTP; Change email address; Reset password; Reauthentication". |
| Where templates are edited | SB-TPL | "Edit templates on the Email Templates page in the dashboard." By API: `"mailer_subjects_confirmation"`, `"mailer_templates_confirmation_content"`, `"mailer_subjects_recovery"`, `"mailer_templates_recovery_content"`, … in `PATCH …/config/auth`. |
| Sender name and address | SB-SMTP | Set with the SMTP settings: `smtp_admin_email` (the From address) and `smtp_sender_name` (§1.2). No other place to set them was found. |
| Link variables | SB-TPL | "`{{ .ConfirmationURL }}` \| Contains the confirmation URL." "`{{ .SiteURL }}` \| Contains your application's Site URL. Configure it in your project's authentication settings." |
| What "Confirm email" does | SB-GEN | "**Confirm Email**: Users will need to confirm their email address before signing in for the first time." "Having **Confirm Email** disabled assumes that the user's email does not need to be verified in order to sign in and implicitly confirms the user's email in the database." "This option can be found in the email provider under the provider-specific configuration." |
| Confirmation email only when it is on | SB-TPL | "The confirmation email is sent only when email confirmations are on. In a hosted project, turn on **Confirm email** on the Auth Providers page, or set `mailer_autoconfirm` to `false` with the Management API." "With confirmations off, users are confirmed on sign-up and no email is sent". |
| Do not turn it off under attack | SB-SMTP | "Do not disable email confirmations under pressure." |

### 1.4 Deliverability: what Supabase says

| Fact | Source | Quoted words |
|---|---|---|
| SPF, DKIM, DMARC | SB-SMTP | "**Set up and maintain DKIM, DMARC and SPF configurations.** Work with your email sending service to configure DKIM, DMARC and SPF for your sending domain. This will significantly increase the deliverability of your messages." |
| **A separate sending subdomain** | SB-SMTP | "Use a separate sending domain for authentication -- `auth.example.com` and a separate domain for marketing `marketing.example.com`." "Use a separate From address -- `no-reply@auth.example.com` vs `no-reply@marketing.example.com`." |
| **Link tracking breaks confirmation links** | SB-TPL; SB-PROD | SB-TPL: "Email tracking in an external email provider rewrites the links in Supabase email templates, and the rewritten links don't work. Turn off email tracking in your provider." SB-PROD: "When using a custom SMTP service, some services might have link tracking enabled which may overwrite or deform the email confirmation links sent by Supabase Auth. To prevent this from happening, we recommend that you disable link tracking when using a custom SMTP service." |
| Link scanners use up the link | SB-TPL | "Some email providers scan incoming email for spam or other threats and open the links in it … The scan uses up the `{{ .ConfirmationURL }}` link, so the user gets a "Token has expired or is invalid" error when they open it." Remedies given: "Send an OTP instead of a link" or "Confirm with a button on your own page". |
| **Content flagged for AI products** | SB-SMTP | "Avoid talking about what your application is inside authentication messages. This can be picked up by automated spam filters which will classify the message as marketing and increase its chances of being regarded as spam. This problem is especially apparent if your project is related to: Web3, Blockchain, AI, NFTs, Gambling, Pornography." |
| Other content advice | SB-SMTP | "Don't include promotional content as part of authentication messages." "Reduce the number of links and call-to-actions in authentication messages." "Use short and to-the-point subject lines." |
| Custom domain for the Auth links | SB-SMTP; SB-CD; SB-CDUSE | SB-SMTP: "Setting up a custom domain will reduce the likelihood of your messages being picked up as spam due to another Supabase project's bad reputation." SB-CD: "These are available as a paid add-on for projects on a paid plan". SB-CDUSE: "$0.0137 per hour ($10 per month)." |
| A stand-by service | SB-SMTP | "**Have another SMTP service set up on stand-by.**" |
| Abuse by bot sign-ups | SB-SMTP | "A common source of abuse is bots or attackers signing up users to your application." "Configure CAPTCHA protection for your project, which is the most effective way to control bots in this scenario." |
| Where to look when an email does not arrive | SB-KB | "As the initial step in debugging not-delivered emails, check your project's Auth logs for errors that can occur when handing over to the email providers." "Once handed over to the email provider, Supabase has no control over email delivery." "The email provider's logs are the next place to look for email delivery issues. There are cases where the email provider blocks the delivery due to past bounced-back emails." |

---

## 2. Resend

Sources (Markdown copies):
`RS-SMTP` = [Send emails with SMTP](https://resend.com/docs/send-with-smtp);
`RS-SBSMTP` = [Send emails using Supabase with SMTP](https://resend.com/docs/send-with-supabase-smtp);
`RS-SBKB` = [Get Started with Resend and Supabase](https://resend.com/docs/knowledge-base/getting-started-with-resend-and-supabase);
`RS-DELIV` = [How to maximize deliverability for Supabase Auth emails](https://resend.com/docs/knowledge-base/how-do-i-maximize-deliverability-for-supabase-auth-emails);
`RS-APPROVAL` = [Does Resend require production approval?](https://resend.com/docs/knowledge-base/does-resend-require-production-approval);
`RS-QUOTA` = [What are Resend account quotas and limits?](https://resend.com/docs/knowledge-base/account-quotas-and-limits);
`RS-PRICE` = [What is Resend Pricing](https://resend.com/docs/knowledge-base/what-is-resend-pricing) (and [resend.com/pricing](https://resend.com/pricing), HTML, whose price figures are not in the downloaded page);
`RS-ADD` = [Add and verify a domain](https://resend.com/docs/add-a-domain);
`RS-DOM` = [Verified Domains](https://resend.com/docs/dashboard/domains/introduction);
`RS-VERIFY` = [What if my domain is not verifying?](https://resend.com/docs/knowledge-base/what-if-my-domain-is-not-verifying);
`RS-NC` = [Namecheap DNS guide](https://resend.com/docs/guides/dns/namecheap) (example of the records);
`RS-DMARC` = [Implementing DMARC](https://resend.com/docs/dashboard/domains/dmarc);
`RS-TRACK` = [Open and Click Tracking](https://resend.com/docs/dashboard/domains/tracking);
`RS-REGION` = [Choosing a Region](https://resend.com/docs/dashboard/domains/regions);
`RS-SUPP` = [Email Suppressions](https://resend.com/docs/dashboard/emails/email-suppressions);
`RS-SUPPKB` = [Why are my emails landing on the Suppression List?](https://resend.com/docs/knowledge-base/why-are-my-emails-landing-on-the-suppression-list);
`RS-UNSUB` = [Do you need to add an unsubscribe link…?](https://resend.com/docs/knowledge-base/should-i-add-an-unsubscribe-link);
`RS-WARM` = [Domain and/or IP Warm-up Guide](https://resend.com/docs/knowledge-base/warming-up);
`RS-SENS` = [How to ensure sensitive data isn't stored on Resend](https://resend.com/docs/knowledge-base/how-do-i-ensure-sensitive-data-isnt-stored-on-resend).

### 2.1 SMTP settings

| Fact | Source | Quoted words |
|---|---|---|
| Host, port, user, password | RS-SMTP | "**Host**: `smtp.resend.com`"; "**Port**: `25`, `465`, `587`, `2465`, or `2587`"; "**Username**: `resend`"; "**Password**: `YOUR_API_KEY`". |
| Security per port | RS-SMTP | "SMTPS \| `465`, `2465` \| Implicit SSL/TLS (Immediately connects via SSL/TLS)"; "STARTTLS \| `25`, `587`, `2587` \| Explicit SSL/TLS (First connects via plaintext, then upgrades to SSL/TLS)". |
| For Supabase | RS-SBSMTP | "**Host**: `smtp.resend.com`"; "**Port**: `465`"; "**Username**: `resend`"; "**Password**: `YOUR_API_KEY`". Prerequisites: "A Resend API key"; "A verified domain". |
| SMTP shares the API rate limit | RS-SMTP | "Does the rate limit apply when sending with SMTP? Yes, the rate limit is the same as the API". |
| No SMTP server logs | RS-SMTP | "We currently don't provide SMTP server logs for debugging." "Emails sent with SMTP will show in your emails table." |

### 2.2 The Supabase integration

| Fact | Source | Quoted words |
|---|---|---|
| What it is | RS-SBKB | "Resend includes a pre-built integration with Supabase. Connecting Resend as your email provider will allow you to send your Supabase emails (for example, password resets and email confirmations) through Resend." |
| What it does | RS-SBKB | "Open the Resend Integrations settings." "Click **Connect to Supabase** and login to your Supabase account if prompted." "Select a project and click **Select Project**, then select your domain and click **Add API Key**. Resend will create an API key for you. Add a sender name and click **Configure SMTP Integration**." "Click on **Supabase Dashboard** to confirm the integration." |
| What it does not do | RS-SBKB; RS-DELIV | It needs a domain already verified ("select your domain"). It does not set the Supabase custom domain: "Before you go live, set up a custom domain in Supabase." The pages do not say it changes Supabase's rate limit (see the row below) or turns tracking off. **(inference from the steps listed)** |
| **Rate limit after it (conflicts with Supabase)** | RS-SBKB vs SB-SMTP | RS-SBKB: "Once you set Resend as your email provider, you can send additional emails (by default, 25 emails/hour, although you can change the rate limit in your project's authentication settings)." Supabase (SB-SMTP) says 30 per hour. **Conflict recorded; Supabase's own page is the one about its own limit.** |
| Templates through the integration | RS-SBKB | "Using the Resend Integration: simplest, but less customizable email templates." |

### 2.3 Free allowance, first paid tier, limits

| Fact | Source | Quoted words |
|---|---|---|
| Free | RS-QUOTA | "Transactional emails: daily email quota of 100 emails/day and 3,000 emails/month. This quota includes both sent and received emails." "The daily quota is a UTC calendar day (00:00–24:00 UTC) and resets at midnight UTC." "Domains: up to 3 verified domains." |
| First paid tier | RS-PRICE | "Free \| $0/mo \| 3,000 \| Not available"; "Pro \| $20/mo \| 50,000 \| $0.90"; "Pro \| $35/mo \| 100,000 \| $0.90" (plan, price, emails per month, overage per 1,000). "The Free plan is limited to 100 emails per day. Paid plans have no daily sending limit". Domains: "Pro \| 10". |
| **When a quota is hit** | RS-QUOTA | "When a quota stops a send, the API returns a `429` error with `daily_quota_exceeded` or `monthly_quota_exceeded`. Resend doesn't queue or retry that email. You can send it again after the quota resets or after you upgrade your plan." |
| Paid: overages off by default | RS-QUOTA | "Overages are off until a team admin turns on **Transactional pay-as-you-go** on the Usage page. While they are off, sending stops at your monthly quota until the next billing cycle." |
| Sending rate | RS-QUOTA | "All accounts start with a rate limit of 10 requests per second." "The rate limit is **per team**". |
| Bounce and spam thresholds | RS-QUOTA | "All accounts must maintain a bounce rate of under **4%**." "Maintaining a bounce rate above 4% may result in a temporary pause in sending". "All accounts must have a spam rate of under **0.08%**." |

### 2.4 What a new account can do at first

| Fact | Source | Quoted words |
|---|---|---|
| **No sandbox, no approval** | RS-APPROVAL | "No, Resend does not require production approval. All accounts, including free accounts, have immediate production access from the moment you sign up." "There is no sandbox mode, no approval process, and no waiting period." |
| Must send from a verified domain | RS-DOM | "You must add and verify at least one domain to send emails with Resend." |
| Warm-up of a new domain | RS-WARM | "New domain … \| **1** \| Up to 150 emails"; "**2** \| Up to 250 emails"; "**3** \| Up to 400 emails"; "**4** \| Up to 700 emails \| 50 Maximum" (messages per day, per hour). "Each sender has different constraints and needs, so these numbers are meant as a baseline." |

### 2.5 Domain verification and DNS records

| Fact | Source | Quoted words |
|---|---|---|
| Records asked for | RS-ADD | "Provide the DomainKeys Identified Mail (DKIM) and Sender Policy Framework (SPF) configurations (`TXT` and `MX` or `CNAME` records) to your DNS provider. These records must match exactly what Resend generated." |
| Which record is which (example) | RS-NC | "Add MX SPF Record … Type `send` for the `Host`" (example value "`feedback-smtp.us-east-1.amazonses.com`", priority "`10`"); "Add TXT SPF Record … Enter `send` into the `Host` field" (example "`"v=spf1 include:amazonses.com ~all"`"); "Add TXT DKIM Records … Enter `resend._domainkey` into the `Host` field". |
| Newer domains may get CNAMEs | RS-VERIFY | "Older domains show a `TXT` and an `MX` record for SPF, and both must be correct for SPF to verify at all. Domains created after August 2026 may show `CNAME` records instead." |
| Return-Path | RS-ADD | "Return-Path defaults to `send.example.com`, although you can provide a custom path." |
| DMARC (after verifying) | RS-ADD; RS-DMARC | RS-ADD: "After your domain is verified, implement … DMARC". RS-DMARC: "`_dmarc.example.com \| TXT \| v=DMARC1; p=none; rua=mailto:dmarcreports@example.com;`" "we suggest starting with a policy of `p=none;` before moving to a stricter policy." |
| Time to verify | RS-ADD; RS-SBKB | RS-ADD: "your domain will often verify within 15 minutes of adding the DNS records. However, DNS changes can occasionally take up to 72 hours to propagate globally." RS-SBKB: "Wait for the verification to complete (usually takes 5–10 minutes)". |
| Cloudflare proxy warning | RS-ADD | "when shown a CNAME, make sure *not* to use proxying features (e.g., Cloudflare's orange cloud) for that record, as it will prevent verification from completing." |
| **Subdomain recommended** | RS-ADD; RS-DELIV | RS-ADD: "For deliverability best practices, send emails from a subdomain (e.g., `notifications.example.com`) instead of your root domain (`example.com`)." "If you only verify a subdomain, you must send from an address at that subdomain, not your root domain." RS-DELIV: "if you use `auth.example.com` for your authentication emails, you are communicating to the inbox provider that all emails from this subdomain are related to sending authentication emails." |
| Top-level domain restrictions (`.art`) | Resend `llms-full.txt` (whole documentation searched) | Not found for sending domains. The only domain restriction found is about tracking links: "Custom tracking subdomains require us to issue a TLS certificate. Some domains under regional restrictions are not supported by our certificate provider and cannot use custom tracking subdomains." |

### 2.6 Transactional email, tracking, data, suppression

| Fact | Source | Quoted words |
|---|---|---|
| Unsubscribe link | RS-UNSUB | "Transactional emails are generally exempt from including an unsubscribe link. Unlike marketing emails, transactional emails serve a functional purpose, such as account confirmation, password resets, and order confirmations." |
| Tracking is off by default | RS-TRACK; RS-DELIV | RS-TRACK: "Open and click tracking is disabled by default for all domains." RS-DELIV: "Link and open tracking can be great for marketing emails but not for transactional emails." |
| Data location | RS-REGION | Sending regions: "North Virginia (us-east-1)", "Ireland (eu-west-1)", "São Paulo (sa-east-1)", "Tokyo (ap-northeast-1)". "All account data, including email metadata, logs, and API records, is stored in the United States regardless of the sending region you select." |
| Retention | RS-QUOTA | "Resend retains email data for **30 days** across all plans (Free, Pro, and Scale). This includes: Email content and metadata". |
| Turning content storage off | RS-SENS | "Resend can turn off message content storage for teams with additional compliance requirements." Conditions include "The team has been a Resend Pro or Scale subscriber for at least 1 month." "This feature requires a $50/mo add-on." |
| **Suppression of a mistyped address** | RS-SUPPKB; RS-SUPP | RS-SUPPKB: "When sending to an email address results in a hard bounce or spam complaint, Resend places this address on the Suppression List." Reasons include "The recipient's email address **contains a typo**." RS-SUPP: "Suppressions apply to your entire team." "Before removing an email address from the suppression list, ensure the reason for suppression has been addressed, or it will be automatically re-suppressed." Removal: in the dashboard "select **Remove email address**", or by API. **(inference)** A mistyped address is suppressed; the correct address is a different address and is not affected; the mistyped one stays suppressed until removed by hand. |

---

## 3. Postmark

Sources (Postmark's own pages; HTML stripped unless noted):
`PM-SMTP` = [Sending email with SMTP](https://postmarkapp.com/developer/user-guide/send-email-with-smtp);
`PM-SB` = [Integrating Postmark with Supabase via SMTP](https://postmarkapp.com/support/article/integrating-postmark-with-supabase-via-smtp);
`PM-SBINT` = [Integrate Postmark and Supabase](https://postmarkapp.com/integrations/supabase);
`PM-APPROVAL` = [How does the account approval process work?](https://postmarkapp.com/support/article/1084-how-does-the-account-approval-process-work);
`PM-PRICE` = [pricing.txt](https://postmarkapp.com/pricing.txt) (plain text copy of the pricing page);
`PM-MONTHLY` = [How does Monthly Pricing work?](https://postmarkapp.com/support/article/1107-how-does-monthly-pricing-work);
`PM-BILLFAQ` = [Pricing & Billing FAQ](https://postmarkapp.com/support/article/1285-pricing-billing-faq);
`PM-DOMAIN` = [How do I verify a domain?](https://postmarkapp.com/support/article/how-do-i-verify-a-domain);
`PM-START` = [Getting started with Postmark](https://postmarkapp.com/support/article/1002-getting-started-with-postmark);
`PM-REACT` = [An address has been marked as inactive. How can I reactivate it?](https://postmarkapp.com/support/article/903-an-address-has-been-marked-as-inactive-how-can-i-reactivate-it);
`PM-BOUNCE` = [What are bounces and spam complaints?](https://postmarkapp.com/support/article/what-are-bounces-and-spam-complaints);
`PM-RETAIN` = [How long are Inbound and Outbound messages stored in activity?](https://postmarkapp.com/support/article/how-long-are-inbound-and-outbound-messages-stored-in-activity);
`PM-GDPR` = [GDPR FAQ](https://postmarkapp.com/support/article/1218-gdpr-faq);
`PM-LINKS` = [Tracking links](https://postmarkapp.com/developer/user-guide/tracking-links);
`PM-GMAIL` = [Why you can't use a Gmail or Yahoo address to sign up for Postmark](https://postmarkapp.com/blog/why-cant-i-use-gmail-address) (Postmark's own blog, dated "August 16th, 2022").

### 3.1 SMTP settings

| Fact | Source | Quoted words |
|---|---|---|
| Host | PM-SMTP | "After enabling access, you will be able to connect to smtp.postmarkapp.com (for transactional messages) or smtp-broadcasts.postmarkapp.com (for broadcast messages)." |
| Ports and security | PM-SMTP | "Ports - 25, 2525, or 587". "TLS - TLS is available via the STARTTLS SMTP extension. … We recommend you use TLS if possible." |
| Credentials | PM-SMTP | "SMTP Token - The Access Key acts as the username and the Secret Key acts as the password." "SMTP Tokens are unique for each message stream." "The Secret Key should be stored in a safe place since after it has been generated, it's no longer visible." Or: "API Token and Header - The Server API Token acts as the username and password. Header - X-PM-MESSAGE-STREAM: {stream-id}. If left blank, Postmark will use the default `outbound` transactional stream." |
| SMTP access is switched per server | PM-SMTP | "You can separately enable or disable SMTP access for a server via the server's Settings page." |
| SMTP accepts and logs bounces later | PM-SMTP | "The SMTP endpoint will accept all messages and log bounces for any errors it encounters, which are still accessible using our bounce webhooks or bounce API endpoint." |

### 3.2 The Supabase integration

| Fact | Source | Quoted words |
|---|---|---|
| What it is | PM-SBINT | "Getting started is straightforward: Configure Postmark's SMTP credentials in your Supabase project settings, verify your sending domain, and you're ready to send." It is a written guide, not a connector: the steps are done by hand (PM-SB). |
| Prerequisite | PM-SB | "You'll need a verified domain or sender signature in Postmark before you can send authentication emails through Supabase." |
| Step 1 in Postmark | PM-SB | "Click on the Default Transactional Stream (or whichever message stream you'd like to use for authentication emails)"; "Navigate to the Settings tab"; "Scroll down to the SMTP section"; "Click Generate an SMTP token"; "Access Key (this is your SMTP username)". |
| Step 2 in Supabase | PM-SB | "Navigate to Authentication in the sidebar"; "Select SMTP Settings"; "Toggle on Enable Custom SMTP"; "Sender email …"; "Sender name …"; "Host: smtp.postmarkapp.com"; "Port number: 587"; "Username: Your Access Key from Step 1"; "Password: Your Secret Key from Step 1"; "Minimum interval between emails being sent: Leave as default or adjust based on your needs". |
| Test it suggests | PM-SB | "In your Supabase dashboard, go to Authentication > Users"; "Click Add user > Create new user"; "Supabase will send a signup confirmation email through Postmark." (Postmark's claim; no Supabase page read says the dashboard's "Create new user" sends a confirmation email.) |
| **Built-in limit (conflicts with Supabase)** | PM-SB vs SB-SMTP | PM-SB: "Supabase's default email service limits you to just 3 emails per hour!" Supabase says 2 per hour (§1.1). **Conflict recorded; Supabase's own page is the one about its own limit.** |
| If it does not work | PM-SB | "Double-check that your sender email address matches a verified sender signature or domain in Postmark"; "Make sure you copied both the Access Key and Secret Key correctly (the Secret Key is case-sensitive)"; "Verify that port 587 is open on your network". |

### 3.3 Free allowance, first paid tier, limits

| Fact | Source | Quoted words |
|---|---|---|
| Free | PM-PRICE; PM-MONTHLY | PM-PRICE: "**Free** is $0.00/mo and includes 100 emails/month with no overages allowed." "All new accounts start off on our free developer plan with 100 emails per month. Use it for however long you need, it doesn't expire." PM-MONTHLY: "We offer a Free Developer plan that is limited to 100 emails a month with no monthly overages allowed." |
| No tier between 100 and 10,000 | PM-PRICE | "We do not offer a tier between 100 emails/month (our free developer plan) and 10,000 emails/month." |
| First paid tier | PM-PRICE | "10,000 \| $15.00 \| $16.50 \| $18.00" (monthly volume, Basic, Pro, Platform). Basic: "45-day data retention, 5 custom sending domains, unlimited emails/day". Overage "10K–125,000 \| $1.80 \| $1.30 \| $1.20" per 1,000. |
| Paid: never paused | PM-BILLFAQ; PM-MONTHLY | PM-BILLFAQ: "Your sending will not be paused. We will charge you for Additional emails outside of your plan. Currently, it is not possible to disable the sending of Additional emails or set up any limits to your sending." PM-MONTHLY: "Your service will continue working if you send/receive more than your limit". |
| Free: what happens at 100 | — | Not stated beyond "no overages allowed". Whether the 101st email is refused, queued or held was not found. |
| Discount | PM-PRICE | "If you've launched your product, are charging for it, and haven't taken outside investment, contact our support team and we'll give you $75 account credit". |

### 3.4 What a new account can do at first

| Fact | Source | Quoted words |
|---|---|---|
| **Approval before sending to the public** | PM-APPROVAL | "When you first sign up for Postmark you can send to email addresses on any domains you own. Until your account is approved, you won't be able to send to any email address outside the domains you've added to your account and verified. We manually review each new account". |
| **How long** | PM-APPROVAL | "Only an Account Owner can submit an approval. You will see the option to request approval in your account." "The review process will be completed in less than 24 hours on weekdays and a little longer on the weekends. We will reach out and notify you whether you are approved or not." |
| What works while waiting | PM-APPROVAL | "While you are waiting to be approved you can send emails to the domains you have added and confirmed in your account, use our API … You can also send test emails outbound to our sink email address, test@blackhole.postmarkapp.com." "Note, that link tracking is only available once the account has been approved." |
| Sign-up needs a work address | PM-GMAIL | "If you try to sign up with an address from a public domain like Gmail or Yahoo, you are met with this error message: Sorry, we don't allow email addresses on public domains such as Gmail and Yahoo. Please use your work email on a private domain." "we make all folks who sign up fill in a form that explains how they plan on using Postmark, and then manually review each submission." |
| Sign-up question | PM-START | "Once you've set up your account, you'll be greeted by all of our smiling faces and asked to confirm that you're not sending bulk email or spam." |

### 3.5 Domain verification and DNS records

| Fact | Source | Quoted words |
|---|---|---|
| DKIM (TXT, required) | PM-DOMAIN; PM-START | PM-DOMAIN: "A DKIM record will be shown that needs to be added to your DNS as a TXT record." PM-START: "For Domain Verification, however, it is required that you add a DKIM record to the domain's DNS in order to verify the entire domain for sending." |
| Return-Path (CNAME, for SPF) | PM-DOMAIN; PM-START | PM-DOMAIN: "The Return-Path (also known as the envelope-from) is the address where bounces and other email feedback are sent. It's also the value that allows for messages sent by Postmark to pass SPF authentication." "add a new CNAME record with the Hostname and Value shown in your DNS Settings." PM-START: "Add a CNAME record to your DNS with value pm.mtasv.net and set the alias to pm-bounces." "We strongly recommend setting up DKIM and a custom Return-Path". |
| DMARC | PM-DOMAIN | "Gmail and Yahoo don't require strict DMARC policies, so you can get started with a "p=none" policy." |
| Time | PM-DOMAIN | "Once the record is added to your DNS, DKIM will show as verified in your Postmark account within 48 hours. You can use the Verify button to initiate a manual verification check". Same wording for the Return-Path. |
| Other records untouched | PM-DOMAIN | "Adding the DKIM and custom Return-Path record to the domain's DNS will not affect any other DNS records already in place". |
| Subdomain | — | No recommendation to send from a subdomain was found on the Postmark pages read (a page "How to send from subdomains?" exists and was not read). Postmark separates mail by message stream instead (§3.6). |
| Top-level domain restrictions (`.art`) | — | Not found (searched postmarkapp.com). |

### 3.6 Transactional stream, tracking, data, suppression

| Fact | Source | Quoted words |
|---|---|---|
| **Transactional stream** | PM-START | "Servers in Postmark have Transactional and Broadcast Message Streams. Transactional and broadcast traffic do not mix in Postmark, including IP ranges." "Transactional message streams are for messages sent to a single recipient and triggered by a user action like a welcome email, password reset, or receipts. Transactional streams do not support bulk messages." |
| Unsubscribe link | — | Not found on the pages read for transactional streams. |
| Link tracking off by default | PM-LINKS | "None - No links will be replaced or tracked. This is the default setting for all messages and new and existing servers." |
| Data location | PM-GDPR | "Postmark is a US-based company and we also store our data in the US, including personal data of our customers, and the data we process on behalf of our customers." |
| Retention | PM-RETAIN | "Postmark stores email content, events (e.g. delivery, click, open), and metadata for all messages for 45 days by default, however, you can adjust this timeframe from 7 to 365 days with our Retention Add-on." |
| **Suppression of a mistyped address** | PM-BOUNCE; PM-REACT | PM-BOUNCE: "When emails are identified as Hard Bounce or Spam Complaint they are automatically deactivated from your list. The next time you send, these emails will be disregarded." PM-REACT: "To reactivate an address that has become inactive due to a Hard Bounce: … Click on the Reactivate button and the email address will become active again immediately." "reactivating recipients … will not resend any previously failed messages". Spam complaints: "Once a spam complaint is recorded, Postmark will deactivate this address and will not let you reactivate it." "contact us at support@postmarkapp.com and let us know to reactivate the recipient's address." |

---

## 4. Amazon SES

Sources (Developer Guide Markdown copies, `docs.aws.amazon.com/ses/latest/dg/<page>.md`, unless noted):
`SES-SMTP` = [Using SMTP to send email](https://docs.aws.amazon.com/ses/latest/dg/send-email-smtp.html);
`SES-CRED` = [Obtaining Amazon SES SMTP credentials using IAM](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html);
`SES-ENDP` = [Amazon SES endpoints and quotas](https://docs.aws.amazon.com/general/latest/gr/ses.html) (AWS General Reference, HTML);
`SES-SANDBOX` = [Request production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) (HTML);
`SES-QUOTA` = [Managing your Amazon SES sending limits](https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html);
`SES-INC` = [Increasing your Amazon SES sending quotas](https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas-request-increase.html);
`SES-IDENT` = [Creating and verifying identities](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html);
`SES-MAILFROM` = [Using a custom MAIL FROM domain](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html);
`SES-DMARC` = [Complying with DMARC](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html);
`SES-SUPP` = [Using the account-level suppression list](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html);
`SES-REP` = [Reputation metrics messages](https://docs.aws.amazon.com/ses/latest/dg/reputationdashboardmessages.html);
`SES-FAQ` = [Amazon SES FAQs](https://aws.amazon.com/ses/faqs/) (HTML);
`SES-PRICE` = [Amazon SES pricing](https://aws.amazon.com/ses/pricing/) (HTML).

### 4.1 SMTP settings

| Fact | Source | Quoted words |
|---|---|---|
| Two SMTP options | SES-SMTP | "Mail Manager SMTP (recommended) … Use an authenticated Mail Manager ingress endpoint. … Mail Manager message-processing charges apply when a traffic policy accepts a recipient and Mail Manager receives the message." "Amazon SES SMTP interface … Use credentials from an AWS Identity and Access Management (IAM) user." |
| Credentials | SES-CRED | "SMTP credentials are unique to each AWS Region. You need SMTP credentials for each Region where you use this interface. An IAM-based SMTP user name is a 20-character string of letters and numbers." "Your SMTP credentials aren't identical to your AWS access keys." Console: "Choose **SMTP settings** in the left navigation pane"; "Choose **Create SMTP Credentials**"; "you can't view or save your credentials after you close this dialog box." |
| Host | SES-ENDP | Regional, for example "email-smtp.us-east-1.amazonaws.com". |
| Ports and security | SES-CRED | "All connections require Transport Layer Security (TLS). Use STARTTLS or TLS Wrapper to establish an encrypted connection." "Use STARTTLS on port `25`, `587`, or `2587`." "Use TLS Wrapper on port `465` or `2465`." |
| From address must be verified | SES-SMTP | "An email address that you've verified with Amazon SES." |
| Supabase integration | — | None found on AWS pages (searched docs.aws.amazon.com and aws.amazon.com). Supabase lists "AWS SES" among services that work over SMTP (§1.1). |

### 4.2 Free allowance, prices, limits

| Fact | Source | Quoted words |
|---|---|---|
| Free | SES-PRICE | "New AWS customers will receive up to $200 in AWS Free Tier credits, which can be applied towards eligible AWS services, including Amazon Simple Email Service. At account sign-up, you can choose between a free plan and a paid plan. The free plan will be available for 6 months after account creation." "All Free Tier credits must be used within 12 months of your account creation date." No SES-only monthly free email allowance was found on the page. |
| Default plan for new accounts | SES-PRICE | "New SES accounts and account x region combinations with no metered SES activity since June 1, 2025 will start on the Essentials plan beginning July 21, 2026. You can upgrade or switch to à-la-carte pricing at any time." Essentials: "0 – 10M emails / month \| $0.16 per 1,000 emails"; monthly fee "Per account per region per month \| - \| $105 \| $500" (Essentials, Pro, Enterprise). |
| À la carte | SES-PRICE | "Outbound email \| $0.10 / 1,000 emails \| $0.12 per GB of attachment data sent". |
| Sending quota and what happens at it | SES-QUOTA | "**Sending quota**—The maximum number of emails that you can send in a 24-hour period. This quota is calculated on a rolling time period." "If sending a message would exceed the daily maximum for your account, your call to Amazon SES is rejected." |
| Raising it | SES-QUOTA; SES-INC | SES-QUOTA: "When you submit a request to have your account removed from the sandbox, you can also request that your quotas are increased at the same time." "When your account has been removed from the sandbox, you can request additional quota increases at any time by creating a new case in the AWS Support Center." SES-INC: "we might automatically increase the sending quotas for your account." |
| Bounce and complaint thresholds | SES-REP | "If your bounce rate is 5% or greater, we automatically place your account under review. If your bounce rate is 10% or greater, we might pause your account's ability to send additional email". "If your complaint rate is 0.1% or greater, we automatically place your account under review. If your complaint rate is 0.5% or greater, we might pause your account's ability to send additional email". |

### 4.3 What a new account can do at first

| Fact | Source | Quoted words |
|---|---|---|
| **Sandbox** | SES-SANDBOX | "We place all new accounts in the Amazon SES sandbox. The sandbox status for your account is unique per each AWS Region." "You can only send mail to verified email addresses and domains, or to the Amazon SES mailbox simulator." "You can send a maximum of 200 messages per 24-hour period." "You can send a maximum of 1 message per second." |
| After production access | SES-SANDBOX | "When your account has moved out of the sandbox and into production, you can send email to any recipient, regardless of whether the recipient's address or domain is verified. However, you still have to verify all identities that you use as "From", "Source", "Sender", or "Return-Path" addresses." |
| The request | SES-SANDBOX | "select either the Marketing or Transactional radio button"; "Transactional email - Sent on a one-to-one basis unique to each recipient usually triggered by a user action such as a website purchase, a password reset request, etc."; "In Website URL, enter the URL of your website"; "check the box that you agree to only send email to individuals who've explicitly requested it and confirm that you have a process in place for handling bounce and complaint notifications." "verifying your domain with SES before requesting production access is a best practice that helps to get your production access request approved faster". |
| **How long** | SES-SANDBOX | "The AWS Support team provides an initial response to your request within 96 hours." "If we're able to do so, we'll grant your request within this 96-hour period. However, if we need to obtain additional information from you, it might take longer to resolve your request." "Once you submit a review of your account details, you can't edit your details until the review is complete." |

### 4.4 Domain verification and DNS records

| Fact | Source | Quoted words |
|---|---|---|
| DKIM: three CNAMEs | SES-IDENT | "copy the three CNAME records that appear in this section to be published (added) to your DNS provider." "Each CNAME record's value is composed of the DKIM token followed by a hosted zone domain (for example, `{{token}}.dkim.{{us-west-2}}.amazonses.com`)." |
| Time | SES-IDENT | "It can take up to 72 hours for changes to DNS settings to propagate. As soon as Amazon SES detects all of the required DKIM records in your domain's DNS settings, the verification process is complete." |
| SPF: custom MAIL FROM subdomain, MX and TXT | SES-MAILFROM | "Messages that you send through Amazon SES automatically use a subdomain of `amazonses.com` as the default MAIL FROM domain." "SES requires you to publish an MX record so that your domain can receive the bounce and complaint notifications that email providers send you. You also have to publish an SPF (type TXT) record". Records: "`{{subdomain}}.{{domain}}.{{com}}` \| MX \| 10 feedback-smtp.{{region}}.amazonses.com"; "`{{subdomain}}.{{domain}}.{{com}}` \| TXT \| "v=spf1 include:amazonses.com ~all"". "The MAIL FROM domain shouldn't be a subdomain that you also use to send email from." |
| DMARC | SES-DMARC | "The name of the TXT record you create should be `_dmarc.{{example.com}}`". Example value "`"v=DMARC1;p=quarantine;rua=mailto:my_dmarc_report@example.com"`". |
| Sending subdomain recommended | — | Not found on the pages read (only the MAIL FROM subdomain above). |
| Top-level domain restrictions (`.art`) | — | Not found (searched docs.aws.amazon.com and aws.amazon.com). |

### 4.5 Data and suppression

| Fact | Source | Quoted words |
|---|---|---|
| Data location and retention of message content | — | Not found on the pages read. Quotas, sandbox and suppression lists are per AWS Region (SES-SANDBOX, SES-QUOTA, SES-SUPP). |
| Unsubscribe for transactional mail | — | Not found on the pages read. |
| **Account-level suppression** | SES-SUPP | "If you started using Amazon SES after November 25, 2019, your account uses the account-level suppression list by default for both bounces and complaints." "Only hard bounces are added to your account-level suppression list." "Email addresses on your account-level suppression list remain there until you remove them." "To bulk add or remove addresses, you must have production access." |
| **Global suppression list** | SES-FAQ | "When a recipient's email address generates a hard bounce, Amazon SES adds that address to a global suppression list. If you try to send an email to an address that is on the global suppression list, the call to Amazon SES succeeds, but Amazon SES treats the email as a hard bounce instead of attempting to send it." "An email address can remain on the suppression list for up to 14 days." |
| Gmail complaints | SES-SUPP | "Gmail doesn't provide complaint data to SES." |

---

## 5. What Gmail and Yahoo require of senders

Sources (HTML stripped):
`G-GUIDE` = [Email sender guidelines](https://support.google.com/a/answer/81126) (Google Workspace Admin Help);
`G-FAQ` = [Email sender guidelines FAQ](https://support.google.com/a/answer/14229414);
`Y-REQ` = [Sender Requirements & Recommendations](https://senders.yahooinc.com/best-practices/);
`Y-FAQ` = [Yahoo Sender Hub FAQs](https://senders.yahooinc.com/faqs/).

| Fact | Source | Quoted words |
|---|---|---|
| **Google: all senders (applies from the first email)** | G-GUIDE | "Requirements for all senders": "Set up SPF or DKIM email authentication for your sending domains." "Ensure that sending domains or IPs have valid forward and reverse DNS records, also referred to as PTR records." "Use a TLS connection for transmitting email." "Keep spam rates reported in Postmaster Tools below 0.3%." "Format messages according to the Internet Message Format standard, RFC 5322." |
| Google: 5,000 or more a day | G-GUIDE | "Starting February 1, 2024, email senders who send more than 5,000 messages per day to Gmail accounts must meet the requirements in this section." "Set up SPF and DKIM email authentication for your domain." "Set up DMARC email authentication for your sending domain. Your DMARC enforcement policy can be set to none." "For direct email, the domain in the sender's From: header must be aligned with either the SPF domain or the DKIM domain." "Marketing messages and subscribed messages must support one-click unsubscribe, and include a clearly visible unsubscribe link in the message body." |
| Google: who counts as bulk; permanent | G-FAQ | "A bulk sender is any email sender that sends close to 5,000 messages or more to personal Gmail accounts within a 24-hour period. Messages sent from the same primary domain count toward the 5,000 limit." "Senders who meet the above criteria at least once are permanently considered bulk senders." |
| Google: one-click unsubscribe not for transactional | G-FAQ | "One-click unsubscribe is required only for marketing and promotional messages. Transactional messages are excluded from this requirement. Some examples of transactional messages are password reset messages, reservation confirmations, and form submission confirmations." |
| Google: spam rate target | G-GUIDE | "Keep spam rates reported in Postmaster Tools below 0.10% and avoid ever reaching a spam rate of 0.30% or higher." |
| Google: DKIM key length | G-GUIDE | "Sending to personal Gmail accounts requires a DKIM key of 1024 bits or longer." |
| Google: recommendation for everyone | G-GUIDE | "To improve email delivery, we recommend that you always set up SPF, DKIM, and DMARC for your domains." "Messages that aren't authenticated with these methods might be marked as spam or rejected with a 5.7.26 error." |
| Google: enforcement | G-FAQ | "Starting November 2025, Gmail is ramping up its enforcement on non-compliant traffic. Messages that fail to meet the email sender requirements will experience disruptions, including temporary and permanent rejections." "A new domain is defined as any domain that hasn't sent more than 5,000 emails a day to personal Gmail accounts since January 1, 2024." "the enforcement progression for new domains will be on an accelerated timetable." |
| Google: new volume | G-GUIDE | "Start with a low sending volume to engaged users, and slowly increase the volume over time." |
| **Yahoo: all senders** | Y-REQ | "Requirements for All Senders: Authenticate your mail Implement SPF or DKIM at a minimum"; "Keep your spam rate below 0.3%"; "Have a valid forward and reverse DNS record for your sending IPs"; "Comply with RFCs 5321 and 5322". |
| Yahoo: bulk senders | Y-REQ | "Requirements for Bulk Senders: … Implement both SPF & DKIM"; "Publish a valid DMARC policy with at least p=none - DMARC must pass"; "Relaxed alignment is acceptable"; "Implement a functioning list-unsubscribe header, which supports one-click unsubscribe for marketing and subscribed messages"; "Honor unsubscribes within 2 days"; "Keep your spam rate below 0.3%". |
| Yahoo: who counts as bulk | Y-FAQ | "A "bulk" sender is classified as an email sender sending a significant volume of mail. We will not specify a volume threshold." |
| Yahoo: one-click unsubscribe not for transactional | Y-FAQ | "No, one-click unsubscribe is only required for promotional/marketing messages. The requirement does not apply to transactional messages (e.g. order confirmations, password resets)." |
| Yahoo: recommendation for everyone | Y-REQ | "Yahoo strongly urges all senders to publish a DMARC policy for each domain that sends mail." "Authenticate every email with DKIM … with a minimum 1024-bit key length". "Don't send bulk/marketing email from the same IPs you use to send user mail, transactional mail, alerts, etc." |
| Top-level domains | G-GUIDE; G-FAQ; Y-REQ; Y-FAQ | Not found: none of the four pages mentions top-level domains or `.art`. |

**What a new domain must have on day one (our summary of the rows above).** For any volume:
SPF or DKIM (Google and Yahoo "all senders"), TLS, valid forward and reverse DNS for the sending
IPs (the sending service's servers, not the owner's), and a spam rate under 0.3%. Both recommend
SPF, DKIM and DMARC for everyone; DMARC with `p=none` and From-alignment become required at bulk
volume (Google: about 5,000 a day to personal Gmail; Yahoo: no number given). One-click
unsubscribe is not required for sign-up confirmation or password reset at any volume.

---

## 6. What to do, in order (built only from the quotes above)

Each step names the rows it rests on. Nothing here is a recommendation of one service.

1. **Choose a sending address.** Supabase advises a separate authentication subdomain such as
   `no-reply@auth.example.com` (§1.4 "A separate sending subdomain"); Resend advises a subdomain
   and, if only the subdomain is verified, the From address must be on it (§2.5 "Subdomain
   recommended"). So decide now between `noreply@<domain>` and `noreply@auth.<domain>`; the
   DNS records below go on whichever is verified.
2. **Create the account.** Resend: production access from sign-up (§2.4). Postmark: sign up with
   an address on a domain you own, not Gmail or Yahoo (§3.4 "Sign-up needs a work address").
   Amazon SES: the account starts in the sandbox in each region (§4.3).
3. **Add the domain and copy the DNS records the service shows**, exactly as shown:
   - Resend: an MX and a TXT (SPF) on `send.<your domain>`, a TXT (DKIM) on
     `resend._domainkey`, or CNAMEs instead on newer domains (§2.5).
   - Postmark: a TXT (DKIM) and a CNAME (Return-Path, `pm-bounces` → `pm.mtasv.net`) (§3.5).
   - Amazon SES: three CNAMEs (DKIM), plus an MX and a TXT (SPF) on a custom MAIL FROM subdomain
     that is not the sending subdomain (§4.4).
   - All three: add a DMARC TXT at `_dmarc`, starting with `p=none` (§2.5, §3.5, §4.4, §5).
   - Resend: do not proxy CNAMEs (§2.5 "Cloudflare proxy warning").
4. **Wait for verification.** Resend: "often … within 15 minutes", up to 72 hours (§2.5).
   Postmark: "within 48 hours" (§3.5). SES: up to 72 hours (§4.4).
5. **Clear the new-account restriction.** Postmark: request approval; "less than 24 hours on
   weekdays" (§3.4). SES: request production access, choose "Transactional", give the website
   URL; "initial response … within 96 hours" (§4.3). Resend: nothing to request (§2.4).
6. **Get SMTP credentials.** Resend: user `resend`, password an API key (§2.1), or let the
   Resend integration create the key and fill Supabase in (§2.2). Postmark: generate an SMTP token
   on the transactional stream; the Secret Key shows once (§3.1, §3.2). SES: create SMTP
   credentials in the SES console for the chosen region; they show once (§4.1).
7. **Turn off open and click tracking** if it is on (§1.4 "Link tracking breaks confirmation
   links"). It is off by default at Resend and Postmark (§2.6, §3.6).
8. **Fill Supabase's SMTP settings** at Authentication > Emails > SMTP Settings: enable custom
   SMTP; Sender email (the From address from step 1); Sender name; Host; Port; Username;
   Password; Minimum interval (§1.2). Hosts and ports: Resend `smtp.resend.com` 465 (§2.1),
   Postmark `smtp.postmarkapp.com` 587 (§3.2), SES `email-smtp.<region>.amazonaws.com` 587 or 465
   (§4.1).
9. **Check "Confirm email" is on** (Authentication > Sign In / Providers > Email) so the
   confirmation email is sent at all (§1.3).
10. **Raise Supabase's email rate limit** from 30 per hour at Authentication > Rate Limits
    (§1.2), and keep it at or below what the service allows (Resend Free: 100 a day, §2.3; SES
    sandbox: 200 a day, §4.3).
11. **Review the templates** on the Email Templates page: short subject, few links, no
    promotion, no description of the product (Supabase names "AI" as a flagged topic) (§1.3, §1.4).
12. **Send a test to an address outside the Supabase team** (for example a personal Gmail
    address), by signing up through the app, then request a password reset (§1.1, §1.3). On
    Postmark before approval and on SES in the sandbox this will fail unless the recipient's
    domain is verified (§3.4, §4.3).
13. **If it does not arrive**, check in this order: Supabase Auth logs (§1.4 "Where to look");
    the service's own log (Resend emails table, Postmark Activity) (§2.1, §3.2); whether the
    address is on the service's suppression list (§2.6, §3.6, §4.5); whether the account is still
    pending approval or in the sandbox (§3.4, §4.3); whether the domain shows verified (§2.5,
    §3.5, §4.4); whether Supabase returned `over_email_send_rate_limit` (§1.2); the spam folder
    and the sender rules (§5).

---

## 7. Comparison (our summary of the quotes; no recommendation)

| | Resend | Postmark | Amazon SES |
|---|---|---|---|
| Free allowance | 100 a day and 3,000 a month; 3 domains (§2.3) | 100 a month, no overages; does not expire (§3.3) | No SES-only free allowance found; AWS Free Tier credits up to $200, free plan 6 months (§4.2) |
| First paid price | Pro $20 a month for 50,000; no daily limit; 10 domains (§2.3) | Basic $15 a month for 10,000; 5 domains; nothing between 100 and 10,000 (§3.3) | Pay per use: $0.16 per 1,000 on the default Essentials plan, $0.10 per 1,000 à la carte; the price table shows no monthly fee for Essentials (§4.2) |
| At a limit | Refused with `429`, not queued (§2.3) | Paid: never paused, billed for extra (§3.3); Free: not stated | Refused (§4.2) |
| New-account restriction | None: "no sandbox mode, no approval process, and no waiting period" (§2.4) | Only to your own verified domains until a manual review, "less than 24 hours on weekdays"; work email needed to sign up (§3.4) | Sandbox: only verified recipients, 200 a day, 1 a second, per region; production access "initial response … within 96 hours" (§4.3) |
| Supabase integration | Yes: "Connect to Supabase" in Resend creates an API key and configures Supabase's SMTP; Supabase custom domain not included (§2.2) | A written guide (manual SMTP entry) (§3.2) | None found (§4.1) |
| DNS records | MX + TXT (SPF) on `send`, TXT (DKIM) (or CNAMEs); DMARC TXT (§2.5) | TXT (DKIM), CNAME (Return-Path); DMARC TXT (§3.5) | 3 CNAMEs (DKIM); optional MX + TXT on a MAIL FROM subdomain; DMARC TXT (§4.4) |
| Data location; retention | Stored in the US; 30 days (§2.6) | Stored in the US; 45 days default (§3.6) | Not found (§4.5) |
| A mistyped address | Suppressed; can be removed by hand (§2.6) | Deactivated on hard bounce; "Reactivate" button (§3.6) | Account list: until removed; global list: up to 14 days (§4.5) |
| Effort to set up | Account, domain records, then the integration fills Supabase in; no review (§2.2, §2.4, §2.5) | Account with a work address, domain records, approval request, SMTP token, Supabase fields by hand (§3.2, §3.4, §3.5) | AWS account, region choice, domain records, production-access request, IAM SMTP credentials, Supabase fields by hand (§4.1, §4.3, §4.4) |

**Arithmetic for the stated volume (our arithmetic).** Tens a day is roughly 300 to 1,500 a
month. Resend Free covers up to 100 a day; Postmark Free (100 a month) does not cover it, so
Postmark starts at $15 a month; SES at $0.16 per 1,000 is under $1 a month. At thousands a day
(for example 3,000 a day, about 90,000 a month): Resend Pro $35 (100,000); Postmark between the
$55 (50,000) and $115 (125,000) tiers, about $55 + 40 × $1.80 = $127 on Basic with overage; SES
about $14.40.

---

## Conflicts recorded

| Topic | Source A | Source B |
|---|---|---|
| Supabase built-in sender's hourly limit | Supabase (SB-SMTP, SB-PROD): 2 per hour | Postmark (PM-SB): "just 3 emails per hour" |
| Supabase limit right after custom SMTP | Supabase (SB-SMTP): "30 messages per hour" (SB-PROD: "30 new users per hour") | Resend (RS-SBKB): "by default, 25 emails/hour" |
| Resend verification time | RS-ADD: "often verify within 15 minutes", up to 72 hours | RS-SBKB: "usually takes 5–10 minutes" |
| Services Supabase names | SB-SMTP: six, Resend first | SB-PROD: "such as SendGrid, AWS SES, etc." |

## Not found (on the pages read)

- Supabase: the dashboard labels of the SMTP fields on Supabase's own pages (taken from Postmark's
  and Resend's guides); the default of "Minimum interval between emails being sent"; any email
  integration offered by Supabase itself; whether the dashboard's "Create new user" sends a
  confirmation email (only Postmark says so).
- Resend: any top-level-domain restriction on sending domains; whether its Supabase integration
  changes Supabase's rate limit or tracking.
- Postmark: what happens on the Free plan at the 100th email of the month; a sending-subdomain
  recommendation (the page "How to send from subdomains?" was not read); unsubscribe rules for
  transactional streams; any top-level-domain restriction.
- Amazon SES: an SES-only free monthly allowance; a Supabase integration; a sending-subdomain
  recommendation; where message content is stored and for how long; unsubscribe rules for
  transactional mail; any top-level-domain restriction.
- Google and Yahoo: anything about top-level domains or `.art`; Yahoo's volume threshold for a bulk
  sender ("We will not specify a volume threshold").
- `.art` specifically: not mentioned on any page read, at any of the five providers.

## Could not be read

- [resend.com/pricing](https://resend.com/pricing): the downloaded HTML carries the feature table
  but not the prices (they are drawn by script); the prices above are from Resend's own pricing
  knowledge-base page (RS-PRICE), which states them.
- Nothing else failed to download.
