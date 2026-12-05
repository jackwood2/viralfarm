# Email receiving for `support@<domain>`: Netlify DNS, ImprovMX, Forward Email, Zoho Mail Free, Cloudflare Email Routing, and how they sit beside Resend and Gmail

Captured 2026-12-05 by the Source curator. Every fact gives its source, the date read
(2026-12-05 for all of them) and the words quoted from it. Nothing was signed up for, bought or
sent; no account was created and no DNS record was changed. Blogs by third parties and memory were
not used.

**The situation this answers.** A small business owns a domain on the `.art` top-level domain.
Its DNS is served by Netlify DNS (name servers of the pattern `dns1.p05.nsone.net`). The domain
already **sends** mail through Resend; its public records today are a DKIM TXT at
`resend._domainkey`, an SPF TXT and an MX on the sub-name `send`, and a DMARC TXT
`v=DMARC1; p=none;` at `_dmarc`. There is **no** MX and **no** TXT on the bare domain. The owner
wants mail sent to `support@<domain>` to arrive in an existing Gmail inbox, at no or little cost,
for a pilot. He was told a free forwarding service such as ImprovMX would do.

**How the quotes were taken.**

- **Raw downloads** (`curl`, no login) of each provider's own pages. Where the provider publishes
  a Markdown copy it was used: Netlify's `…/page.md` copies listed in
  [docs.netlify.com/llms.txt](https://docs.netlify.com/llms.txt); ImprovMX's
  [pricing.md](https://improvmx.com/pricing.md) listed in
  [improvmx.com/llms.txt](https://improvmx.com/llms.txt); Zoho Mail's `…/page.md` copies listed
  in [zoho.com/mail/help/llms.txt](https://www.zoho.com/mail/help/llms.txt); Resend's
  `…/page.md` copies listed in [resend.com/docs/llms.txt](https://resend.com/docs/llms.txt);
  Cloudflare's [Email Routing llms-full.txt](https://developers.cloudflare.com/email-routing/llms-full.txt)
  and a Markdown copy of one Email Service page. Netlify's Support Forums (Discourse) were read
  through their `/raw/<topic-id>` plain-text form. Other pages (ImprovMX guides, Forward Email FAQ
  and pricing, Zoho pricing, Google help) were downloaded as HTML with scripts and tags stripped;
  such a page can split one sentence across elements, so a quote from it joins pieces in the
  page's own order.
- Quotes are cut from that raw text, so they are verbatim, except that Markdown emphasis, link
  targets and escape backslashes are dropped. `…` marks words left out. Where a forum post names a
  customer's domain, the domain is left out with `…`.
- Web search (restricted to the provider's own domain) was used only to find page addresses; no
  fact below rests on a search summary.
- **Netlify's Support Forums** are Netlify's own site. Posts there are of two kinds and are kept
  apart below: **support guides and replies by Netlify staff** (named "Netlify Support" or a staff
  account), and **posts by customers**, which are reports, not Netlify's statements.
- "Not found" means the pages read do not say it; it does not mean the thing does not exist.
- Rows marked **(our arithmetic)**, **(inference)** or **(our summary)** are ours, not the
  provider's.
- `docs/evidence/email-sending.md` (read the same day) already quotes Resend's sending records and
  Google's sender rules; this file re-reads what it needs and adds the receiving side.

---

## 1. Netlify DNS

Sources:
`NL-REC` = [DNS records](https://docs.netlify.com/manage/domains/configure-domains/dns-records) (Markdown copy);
`NL-NS` = [Netlify name servers](https://docs.netlify.com/manage/domains/configure-domains/netlify-name-servers) (Markdown copy);
`NL-SETUP` = [Netlify DNS: set up](https://docs.netlify.com/manage/domains/set-up-netlify-dns) (Markdown copy);
`NL-G178` = Support Guide [How can I receive emails on my domain?](https://answers.netlify.com/t/support-guide-how-can-i-receive-emails-on-my-domain/178) (Netlify staff; "Last reviewed by Netlify Support in July 2025"; the thread below it, replies by staff account `luke`);
`NL-G17430` = Support Guide [What are the NETLIFY and NETLIFYv6 type DNS records?](https://answers.netlify.com/t/support-guide-what-are-the-netlify-and-netlifyv6-type-dns-records-how-do-i-delete-these-records/17430) ("Last reviewed by Netlify Support - July, 2025");
`NL-API` = [Netlify API OpenAPI document](https://open-api.netlify.com/swagger.json), definition `dnsRecordCreate`;
`NL-T135855` = forum thread [Multiple DNS Records Only Propagating As a Single Record](https://answers.netlify.com/t/multiple-dns-records-only-propagating-as-a-single-record/135855) (customer post 2024-12-31, staff reply `sid.m`);
`NL-T165657` = forum thread [Netlify DNS only serving one of two TXT records at apex](https://answers.netlify.com/t/netlify-dns-only-serving-one-of-two-txt-records-at-apex-spf-record-not-propagating/165657) (customer posts 2026-07-22 and 2026-08-03; no staff reply in the thread);
`NL-T155222` = forum thread [DNS Issue: MX and TXT Records Not Propagating](https://answers.netlify.com/t/dns-issue-mx-and-txt-records-not-propagating-for-concept-bm-de/155222) (customer post 2025-08-04, staff reply `sid.m`).

### 1.1 Does Netlify provide email? Which name servers?

| Fact | Source | Quoted words |
|---|---|---|
| **Netlify does not provide email** | NL-G178 | "That's a really common question! Netlify does not provide email services. But no worries! You can choose a service yourself, and then set up the DNS records required by that email provider at Netlify." |
| Which providers it names | NL-G178 | "Any mail provider should work with our DNS hosting, from major ones like GSuite and Outlook to your own mail server. Some specific services customers have reported working well that are cheap or free are: Zoho mail … has a very cheap plan for "full" email service. You can also consider a email forwarding service like ImprovMX …, which is free forever, but somewhat more limited in functionality." |
| Records for an email provider are added by the owner | NL-REC | "You can also add your own DNS records to point to other services, such as an email provider." |
| **Condition for hosting such records** | NL-REC | "Note that you can host records for other services, such as your mail provider or your backend API, with us as long as you host at least one website with us that uses the domain." |
| Which records the provider needs | NL-G178 | "Please consult the documentation for the email service to find out which DNS records it requires. … Once you know what the required records are, be sure to add all of them to Netlify DNS." |
| **Name-server pattern** | NL-NS | "From your domain dashboard, under **Name servers**, you'll find a list of available name servers for your domain in a format simliar to `dns1.p01.nsone.net`." (spelling as on the page) "Netlify's name servers will vary depending on your domain." |
| **NS1 runs Netlify DNS; owners have no NS1 login** | NL-G178 (staff reply `luke`, 2020-11-18) | A customer wrote that Google said "We've detected that your domain host is NS1". Staff: "Google is right about the DNS service at NS1 but they are incorrect about you having access to the NS1 account." "Because of this, I would recommend you just make the records at Netlify manually yourself." |

### 1.2 How a record is added, and what goes in each field

| Fact | Source | Quoted words |
|---|---|---|
| Record types offered | NL-REC | "**MX**: Mail exchange record, which is used in routing requests to mail servers." "**TXT**: Text record, up to 255 characters." "**SPF**: Sender Policy Framework record, a deprecated record type formerly used in e-mail validation systems (use a TXT record instead)." |
| Where | NL-REC | "Select … Domains from the top navigation." (the page builds this line from a component) "Select the domain (or DNS zone) you want to add a new DNS record for." "At the bottom of the **DNS records** section, select **Add new record**." "Choose the type of record to create from the menu and fill in the remaining options. The fields you need to fill out will depend on the type of record you select." "Select **Save** to create the record and make the changes live." |
| Where (guide wording) | NL-G178 | "In the Admin UI for your site, go to **Domain Management - Production domains** and **click the `Go to DNS panel` link** to the right of your production domain … You can also get to the page to add the record via `/teams/{account_slug}/dns/{domain}`" |
| **The fields for an MX record** | NL-G178 | "**Record type** - select MX." "**Name** - just the @ symbol, nothing else needed. This will default to the name of your Netlify site name." "**Value** - this will be the server path provided by your email service. Do not include http:// or https://." "**TTL** **(Time** **To Live)** - this will default to 3600 seconds and the default is usually appropriate." |
| Priority field | NL-API; IMX-NETLIFY (§2) | Netlify's own guide does not list a Priority field in its text (its screenshot could not be read). The API's `dnsRecordCreate` has `"type"`, `"hostname"`, `"value"`, `"ttl"`, `"priority"`, `"weight"`, `"port"`, `"flag"`, `"tag"`. ImprovMX's Netlify guide names it: "Priority - 10". |
| **Name field for the bare domain** | NL-G178; IMX-NETLIFY; G-SPFSET (§6) | Netlify: "just the @ symbol, nothing else needed." ImprovMX's Netlify guide: "Name - @" (MX) and "Name -@" (TXT). Google: "If the host is the same domain (not subdomain) you are adding the TXT record to, enter the @ symbol." |
| Why the name field goes wrong | IMX-VALID (§2) | "Many DNS providers automatically append your domain name to the hostname value of records. In these scenarios, you'll want to use the default representation of the root domain (often "@") or leave the hostname blank to properly set your record. … You can often see this misconfiguration by querying your domain name repeated against itself." |
| Propagation | NL-REC; NL-G178 | NL-REC: "Remember, it may take up to a few hours for record changes to propagate." NL-G178: "wait time will vary, based on the TTL of your OLD settings. Typically 15 minutes to 1 hour." |
| Editing a record | NL-REC | "To make DNS changes, you need to first add a new record with the new value and then delete the old record. DNS allows multiple entries for the same name and type, so you can avoid downtime by making changes this way." |
| How to check a record is live | NL-G178 (staff reply `luke`, 2020-10-05) | "You can send an email to that email address to see if it is delivered." "For the MX record itself, you can make DNS queries to test it. Google provides a free web based tool to do DNS lookups here: https://toolbox.googleapps.com/apps/dig/" |

### 1.3 Several MX records and a TXT on the bare domain, beside the website's records

| Fact | Source | Quoted words |
|---|---|---|
| What Netlify puts at the apex for the website | NL-REC; NL-G17430 | NL-REC: "For domains managed by Netlify, we will automatically create "NETLIFY" records that point to our servers when you assign a domain or subdomain for your site." NL-G17430: "The DNS record types of NETLIFY and NETLIFYv6 are special "alias" records within Netlify DNS. They will return the IP addresses for the closest CDN nodes". |
| **The only restriction found on records beside NETLIFY records** | NL-G17430 | "This error occurs when you try to create an A or AAAA type DNS record, and there is a conflicting NETLIFY or NETLIFYv6 type record." Staff (`luke`, 2022-02-25), in the same thread: "You have existing CNAME records for both `…` and `www.…`. Those CNAME record block the creation of the NETLIFY type records." No restriction on MX or TXT beside NETLIFY records was found. |
| Several entries for one name are allowed | NL-REC | "DNS allows multiple entries for the same name and type". |
| **Two MX and two TXT at an apex, served by Netlify DNS** | NL-T135855 (staff `sid.m`) | Staff, after refreshing a customer's zone, shows a lookup of the apex answering with two TXT (`"v=spf1 include:icloud.com ~all"` and `"apple-domain=…"`) and two MX (`10 mx02.mail.icloud.com.`, `10 mx01.mail.icloud.com.`). |
| **Customers report a second apex record not being served** | NL-T135855; NL-T165657; NL-T155222 (customer posts) | NL-T135855 (customer): "When I look up the TXT records for my domain …, I have discovered I only get one returned despite there being 2 set for the domain. This is also occurring for the MX records." Staff reply: "I refreshed these records on our end and I'm now seeing them successfully propagated". NL-T165657 (customer, 2026-07-22): "Both show as saved in my Netlify DNS panel, but public DNS lookups only ever return the google-site-verification record." "This looks like the known issue where Netlify only serves one of multiple TXT records at the same hostname." Second customer (2026-08-03): "SPIF continues to resolve to apex-loadbalancer.netlify.com from the CNAME record that Netlify created." No staff reply in that thread. NL-T155222 (customer): "my MX and TXT records are not propagating"; staff: "I've routed this request to our helpdesk, we'll follow up via email." |
| Is this a "known issue" in Netlify's documentation? | — | Not found. The phrase "known issue" is a customer's; no Netlify documentation page read mentions it. **(our summary)** Staff fixed one case by refreshing the zone; the fix is done on Netlify's side. |

---

## 2. ImprovMX

Sources (ImprovMX's own pages; HTML stripped unless noted):
`IMX-PRICE` = [pricing.md](https://improvmx.com/pricing.md) (Markdown) and [Pricing](https://improvmx.com/pricing/);
`IMX-LIMITS` = [Sending/Receiving Limits](https://improvmx.com/guides/sending-receiving-limits/);
`IMX-ATTACH` = [What are the allowed attachments?](https://improvmx.com/guides/what-are-the-allowed-attachments/);
`IMX-SIZE` = [I'm Getting a 'Too Much Mail Data' Error](https://improvmx.com/guides/im-getting-a-too-much-mail-data-error/);
`IMX-LIGHT` = [Do you offer any cheaper plans?](https://improvmx.com/guides/cheaper-plans/);
`IMX-NETLIFY` = [Netlify DNS Setup For ImprovMX](https://improvmx.com/guides/netlify/);
`IMX-MXSPF` = [Viewing MX & SPF Records](https://improvmx.com/guides/mx-spf-records/);
`IMX-VALID` = [Why aren't my DNS Records validating?](https://improvmx.com/guides/why-arent-my-dns-records-validating/);
`IMX-STRICT` = [Strict MX Verification](https://improvmx.com/guides/strict-mx-verification/);
`IMX-MULTI` = [Can I use MX records from multiple forwarders?](https://improvmx.com/guides/can-i-use-mx-records-from-multiple-forwarders/);
`IMX-COMBINE` = [Combining SPF Records](https://improvmx.com/guides/combining-spf-records/);
`IMX-WHYSPF` = [Why does ImprovMX need SPF?](https://improvmx.com/guides/why-does-improvmx-need-spf/);
`IMX-CATCH` = [Catchall / Wildcard Aliases](https://improvmx.com/guides/catchall-wildcard-aliases/);
`IMX-READ` = [Are you reading my emails?](https://improvmx.com/transparency/are-you-reading-my-emails/);
`IMX-LOGS` = [Log configuration](https://improvmx.com/guides/privacy-logging-levels/);
`IMX-PROC` = [How is incoming email processed?](https://improvmx.com/guides/how-is-incoming-email-processed/);
`IMX-SRS` = [Do you support SRS?](https://improvmx.com/guides/do-you-support-srs-sender-rewriting-scheme/);
`IMX-ARC` = [Do you support ARC?](https://improvmx.com/guides/do-you-support-arc-authenticated-received-chain/);
`IMX-DKIMFWD` = [Why are forwarded emails missing DKIM signing?](https://improvmx.com/guides/forwarded-emails-missing-dkim-signing/);
`IMX-SPAM` = [Why are emails landing in spam?](https://improvmx.com/guides/emails-landing-in-spam/);
`IMX-FILTER` = [Use Gmail Filters to Prevent Emails Marked As Spam](https://improvmx.com/guides/use-gmail-filters-to-prevent-emails-marked-as-spam/);
`IMX-SELF` = [Testing your forwarding from the same Gmail account](https://improvmx.com/guides/testing-forwarding-same-gmail-account/);
`IMX-TEST` = [How do I test my alias is working?](https://improvmx.com/guides/testing-your-aliases/);
`IMX-TLD` = [Using Free Domains on ImprovMX](https://improvmx.com/guides/using-free-domains/);
`IMX-GSENDAS` = [Sending emails using Gmail's "send mail as"](https://improvmx.com/guides/send-emails-using-gmail/);
`IMX-GSMTP` = [Gmail with ImprovMX SMTP](https://improvmx.com/guides/gmail-smtp/);
`IMX-SMTP` = [Introduction to ImprovMX SMTP](https://improvmx.com/guides/smtp-introduction/);
`IMX-CRED` = [Create SMTP Credentials](https://improvmx.com/guides/create-smtp-credentials/);
`IMX-DKIM` = [Adding DKIM Records](https://improvmx.com/guides/adding-dkim-records/);
`IMX-DMARC` = [Adding DMARC Records](https://improvmx.com/guides/adding-dmarc-records/);
`IMX-ALT` = [Gmail is ending "Send as" — your options](https://improvmx.com/guides/gmail-send-as-alternatives/).

### 2.1 Free tier, limits, first paid price

| Fact | Source | Quoted words |
|---|---|---|
| **Free** | IMX-PRICE | Free "$0": "1 domain"; "25 aliases"; "500 emails forwarded per day"; "7-day Email log retention"; "99% uptime guarantee"; "API access". Table: "Rules \| 0"; "Emails sent via SMTP \| 0". |
| Free: what happens over the limit | IMX-LIMITS | "Free accounts Receiving: 500 emails / day Sending: 0". "After that, we stop processing mail for your account until your quota resets: at 00:00 UTC for free accounts … Mail received after that is bounced to senders with a short over-quota message asking them to try again later." |
| **Message size** | IMX-SIZE; IMX-ATTACH | IMX-SIZE: "ImprovMX enforces a single maximum email size of 50MB across all plans." IMX-ATTACH: "We forward emails with attachments for up to 50Mb per email (including message and attached files). Of course, the end mail server need to be able to accept this attachment size. For example, Gmail limits it to 25Mb." |
| Refused attachment types | IMX-ATTACH | "Here are the extensions that are not allowed on ImprovMX: .ade .adp .bat .chm .cmd .com .cpl .dll .exe …" (34 extensions listed). |
| **First paid price** | IMX-LIGHT; IMX-PRICE | IMX-LIGHT: "we offer the Light plan at $50/year. It sits between our Free and Premium tiers". "Up to 5 domains"; "25 aliases per domain"; "150,000 forwarded emails/month"; "750 emails/month sent via SMTP"; "5 rules per domain". IMX-PRICE: "Premium \| $9/month or $90/year"; "Pro \| $24/month or $240/year". |
| Lowest monthly-billed price | IMX-PRICE | Premium "$9/month". **(our arithmetic)** Light $50/year is about $4.17 a month, billed yearly. |

### 2.2 DNS records it asks for, and how they go into Netlify

| Fact | Source | Quoted words |
|---|---|---|
| Records needed | IMX-MXSPF | "To use ImprovMX's email forwarding feature, you'll first need to set up MX and SPF records in your domain's DNS settings." "Go to your domain's Settings (cogwheel) → DNS records. Scroll down, you will see your MX and SPF records." |
| **MX records, in Netlify** | IMX-NETLIFY | "In Netlify, go to DNS -> Select your domain -> Add new record." "Record type - MX"; "Name - @"; "Priority - 10"; "Value - mx1.improvmx.com"; "TTL - leave blank"; "Repeat when adding second MX record but: Priority - 20 Value - mx2.improvmx.com". |
| **SPF record, in Netlify** | IMX-NETLIFY | "In the ImprovMX dashboard, find the SPF Records section and copy Recommended Value." "Record type - TXT"; "Name -@"; "Value - v=spf1 include:spf.improvmx.com ~all (or your recommended value)"; "TTL - leave blank". |
| Verification TXT | — | None asked for: the pages read name only the MX and SPF records for forwarding. DKIM records are "needed only for SMTP sending" (IMX-DKIM, §2.5). |
| One SPF record per domain | IMX-COMBINE; IMX-VALID | IMX-COMBINE: "A domain can have only one SPF record, and multiple SPF records will cause authentication failures." IMX-VALID: "The domain has multiple SPF records set, which is invalid. Please remove the extra record(s), or concatenate them into a single record which includes ImprovMX (include:spf.improvmx.com)." "SPF records should now explicitly be published as a TXT (type 16) record." |
| Why a receiving service asks for SPF | IMX-WHYSPF | "The main reason is to better handle bounces." "That way, when we forward an email, we set the MAIL FROM domain part to yours (the recipient) since we are listed on your domain's SPF records." |
| Other MX records on the same name | IMX-STRICT; IMX-MULTI | IMX-STRICT: "Strict MX Verification is on by default. It alerts you when another MX record outranks ImprovMX". IMX-MULTI: "With Strict MX Verification on (the default), ImprovMX's MX records must have the highest priority." |
| **Verification and time** | IMX-NETLIFY; IMX-VALID | IMX-NETLIFY: "DNS changes can take up to 24-48 hours to propagate, but usually happen sooner. We'll notify you once detected. You can also click 'Check Again' on the ImprovMX dashboard to see if it's updated." "Domain will display a green "Forwarding" badge once DNS changes have propagated." IMX-VALID: "Please allow up to 24 hours before troubleshooting DNS records." |

### 2.3 Catch-all, storage, privacy

| Fact | Source | Quoted words |
|---|---|---|
| **Catch-all** | IMX-CATCH | "When you add a domain to ImprovMX, a catch-all alias is created by default." "In the Alias field → enter * (wildcard)." |
| **Stores or only relays** | IMX-READ | "All the emails we receive are stored until they are successfully forwarded, and then deleted right after." "In the event, we can't successfully forward an email, or when we can't accept it because of a temporary issue, we store them only if you have opted-in in your account via the privacy level. By default, the option is disabled." "In that case, the email will be stored for seven days (as long as our logs) then automatically deleted." |
| Reading mail | IMX-READ | "TLDR: No, we are not." |
| Logs | IMX-LOGS | "We keep email logs for 7 days by default, after which they are automatically deleted." "Only paid subscribers can extend log retention beyond 7 days". Levels: "Minimum", "Standard" ("Subject"; "From"; "Recipient"; "Forwarded-to address"), "Full" ("plus storage of undelivered emails"). |

### 2.4 Forwarding to Gmail: SPF, SRS, ARC, DKIM, spam

| Fact | Source | Quoted words |
|---|---|---|
| **SRS** | IMX-SRS | "we implement our own custom version of SRS behind the scenes." "we rewrite the envelope sender (Return-Path) to a special address at a domain we control. When your mail is forwarded through us, this rewritten Return-Path ensures that SPF checks pass at the recipient's mail server." |
| **ARC** | IMX-ARC | "At ImprovMX, we support ARC by signing emails that are forwarded through our service. However, we do not validate emails that arrive with an existing ARC signature." |
| **No own DKIM on forwarded mail since 2026-04-10** | IMX-DKIMFWD | "As of April 10, 2026, ImprovMX no longer adds its own DKIM signature to forwarded email." "now it's passed through with whatever DKIM signature (if any) the original sender applied." "Forwarding always breaks SPF — the Return-Path is SRS-rewritten — so forwarded mail relies entirely on the original sender's DKIM signature surviving the hop. If the sender DKIM-signs their outbound mail, DMARC aligns and the forwarded message delivers cleanly. If they don't, the message may be quarantined at strict receivers. This is true of all forwarding services, not just ImprovMX." "There's no workaround on our side." |
| (older page, conflicting) | IMX-PROC | "We sign the email with DKIM further to prevent spoofing." — see Conflicts. |
| DMARC of forwarded mail | IMX-DMARC | "Forwarded mail is not affected. Forwarding keeps the original sender's address, so it's governed by their domain's DMARC policy, not yours." |
| **Testing from the same Gmail account** | IMX-SELF | "If you're using Gmail or Google Workspace, and you try sending a test email from your own address to your ImprovMX alias that forwards back to yourself, it often ends up in the spam folder." "Google sees the forwarded copy arrive with the same Message-Id it just sent out and silently deduplicates it." "To test your forwarding cleanly without tripping Google's loop detection, send from an address that is not your own gmail address." |
| A Gmail filter against spam marking | IMX-FILTER | "Sometimes Gmail can be overzealous in marking emails as spam. This can result in emails from newly setup ImprovMX domains being sent to the spam folder." "enter the alias you are forwarding in the To: field, then click Create filter." "check the Never send it to Spam tickbox". |
| If a test does not arrive | IMX-TEST | "First of all, check your spam / junk mail folder." "the next step would be to check your ImprovMX logs to see whether the test message was received by our servers." "If your message isn't listed here, it means we haven't received it at all." Also: "on your Dashboard, click the … next to the alias and choose Send Test." |
| Other causes listed | IMX-SPAM | "DNS records such as SPF or DMARC/DKIM haven't propagated or authentication fails." "Your domain or sending IP address is listed on a block list." |

### 2.5 Replying as the address ("send as")

| Fact | Source | Quoted words |
|---|---|---|
| **ImprovMX SMTP is paid only** | IMX-SMTP; IMX-GSMTP; IMX-PRICE | IMX-SMTP: "NOTE: this is a paid plan feature." IMX-GSMTP: "You must also be a paid subscriber to use ImprovMX SMTP." Free: "Emails sent via SMTP \| 0"; Light: "750 SMTP sends per month". |
| Gmail with ImprovMX SMTP (paid) | IMX-GSMTP | "SMTP server is smtp.improvmx.com"; "Port should remain 587"; "Username is the new alias address"; "Password inserted is the password chosen in Step 1"; "Secure connection with TLS"; "Treat as an alias should be unchecked." Prerequisites: "Create an SMTP Credential in the ImprovMX Dashboard"; "Adding DKIM records in DNS". |
| Credentials | IMX-CRED | "Select your domain and open the SMTP Credentials tab." "Fill in the username (alias) and password of your choice and click add." |
| DKIM for sending (paid) | IMX-DKIM | "DKIM records are needed only for SMTP sending". Example: "Type: CNAME • Name: dkimprovmx1._domainkey • Target: dkimprovmx1.improvmx.com"; second: "dkimprovmx2._domainkey" → "dkimprovmx2.improvmx.com". |
| Free route: Gmail's own SMTP | IMX-GSENDAS | "SMTP server: smtp.gmail.com"; "Port: 587"; "Username: Your Gmail address (including @gmail.com)." "Password: the password you generated on Step 2." (an App Password; "you need to have two factor authentication enabled for your Google account"). |
| Free route: its weakness | IMX-GSENDAS | "It also lacks proper email authentication (SPF, DKIM, and DMARC), which many mail providers now require. As a result, some providers - such as Yahoo - may reject messages sent this way entirely, while others may send them to spam." "The "via Gmail" label appears when using Google's "Send mail as" - it's not removable." |
| **Both routes rely on Gmail "Send mail as", which Google is removing** | IMX-GSENDAS; IMX-GSMTP; IMX-ALT; G-3P (§7) | IMX-GSENDAS / IMX-GSMTP: "Note: Google is removing Gmail's "Send mail as" in January 2027". IMX-ALT: "Google has announced that in January 2027 it will remove Gmail's "Send mail as" for third-party addresses like your custom domain." "Gmail may even start blocking new setups during 2026". "Note: every option here sends through ImprovMX SMTP, which requires a paid plan." Google's own words are in §7. |
| Alternatives ImprovMX names | IMX-ALT | "Desktop and Android — use Thunderbird." "Mac or iPhone — use Apple Mail." "A full web and mobile replacement for Gmail — use a full inbox: Fastmail or Zoho Mail." |

### 2.6 Top-level domains

| Fact | Source | Quoted words |
|---|---|---|
| **Refused TLDs** | IMX-TLD | "certain TLDs (Top-Level Domains) are associated with increased levels of abuse and spam and so we made the decision to disallow them on our service going forward. The list of domain TLDs not currently allowed is as follows: .tk .ml .ga .cf .gq". `.art` is not on that list. |

---

## 3. Forward Email (forwardemail.net)

Sources (HTML stripped):
`FE-FAQ` = [Frequently Asked Questions](https://forwardemail.net/en/faq) (one long page; section titles given in the rows);
`FE-PRICE` = [Private Business Email (plans and pricing)](https://forwardemail.net/en/private-business-email);
`FE-LLMS` = [forwardemail.net/llms.txt](https://forwardemail.net/llms.txt).

### 3.1 Free tier, `.art`, first paid price

| Fact | Source | Quoted words |
|---|---|---|
| **Free plan** | FE-PRICE | "Free Only supports email forwarding $0/month for unlimited domains". "Unlimited inbound email"; "Spam protection"; "50 MB attachment limit"; "Send Mail As with Gmail"; "Catch-all email addresses"; "Multiple recipients per alias". "Limitations: Email forwarding only, which means you cannot send mail". |
| Free plan cannot send or store | FE-PRICE | "No, the Free plan only supports email forwarding. You can receive emails at your custom domain and forward them to your existing email address, but you cannot send emails directly from your custom domain or store emails on our servers." |
| **`.art` is not allowed on the free plan** | FE-FAQ, "What domain name extensions can be used for free?" | "As of March 31, 2023 we enforced a new blanket spam rule to protect our users and service. This new rule allows only the following domain name extensions to be used on our free plan: ac ad ae ag ai al am app ar as at au ax ba be bg br by bzh ca cat cc cd ch ck co com cz de dev … xyz yt za". `art` is not in the list (checked entry by entry). **(inference)** A `.art` domain needs a paid plan at Forward Email. |
| Newly registered domains | FE-FAQ, "Why do newly registered or recently expired domains require a paid plan?" | "A domain created within the past 90 days can use the free plan when it is a new name. It needs a paid plan until it is 90 days old if it was in use before …, if it ends in .cc, .id, .jp, .online, .ws, or .xyz … or if Cloudflare's filter for malware, phishing, and adult content blocks it." |
| **First paid price** | FE-PRICE | "Enhanced Protection Send & receive as you@yourdomain.com $3/month for unlimited domains". "Unlimited aliases ($0/user)"; "10 GB pooled storage"; "Unlimited outbound (reputation-based)"; "Send outbound SMTP email". Next: "Team … $9/month for unlimited domains". |
| Outbound sending limit (paid) | FE-FAQ, "What are your outbound SMTP limits?" | "New senders start at 300 messages per day, or 900 on the Team plan". |
| Message size | FE-FAQ, "How do you process an email for forwarding?" | "If the message exceeds the maximum size of 50mb, then it is rejected with a 552 error code." |
| Inbound rate limits | FE-FAQ, "Do you have rate limiting?" | "Tier 1 – Truth sources (e.g. gmail.com, microsoft.com, apple.com): limited to 100 GB per day globally." "Tier 3 – All other senders: limited to 1 GB and/or 1000 messages per day globally, 1 GB and/or 1000 messages per Sender+domain daily, and a burst limit of 50 messages per Sender+domain per minute." |

### 3.2 DNS records

| Fact | Source | Quoted words |
|---|---|---|
| **MX** | FE-FAQ, "How do I get started and set up email forwarding?" | "Note that there should be NO other MX records set. Both records shown below MUST exist." Name `"@", ".", or blank`, TTL `3600`, Type `MX`, Priority `0`, Value `mx1.forwardemail.net`; same with `mx2.forwardemail.net`. |
| Forwarding rule (free plan) is a TXT | same | "If you are on a paid plan, then you must completely skip this step and go to step five! If you are not on a paid plan, then your forwarded addresses will be publicly searchable". "Option A: If you are forwarding all emails from your domain … to a specific address "user@gmail.com": … TXT forward-email=user@gmail.com". |
| **SPF** | FE-FAQ, "How do I set up SPF for Forward Email?" | Name `"@", ".", or blank`, TXT: "v=spf1 a include:spf.forwardemail.net -all". "If you are using Gmail (e.g. Send Mail As) or G Suite, then you'll need to append include:_spf.google.com to the value above". "We recommend to use the "-all" approach to prevent domain forgery." |
| Verification TXT (paid) | FE-FAQ, wildcard-subdomain section | "Keep the `forward-email-site-verification=` TXT record published at your root domain". |
| Apex CNAME warning | same | "Do not add a CNAME record on the root/apex (`@`) itself, as it conflicts with your MX, TXT, and other records." |
| Several MX providers | FE-FAQ, "Can I use multiple MX exchanges and servers for advanced forwarding?" | "Yes, but you should only have one MX exchange listed in your DNS records. Do not attempt to use "Priority" as a way to configure multiple MX exchanges." |
| Netlify listed | FE-FAQ | Registrar table: "Netlify — Log in (Select your domain) Setup Netlify DNS". |
| **Time** | FE-FAQ | "Estimated Setup Time: Less than 10 minutes". "Verify your DNS records using our "Verify Records" tool available at My Account Domains Setup." "Note that it might take some time for your DNS records to propagate." |

### 3.3 Catch-all, storage, forwarding to Gmail, send-as

| Fact | Source | Quoted words |
|---|---|---|
| **Catch-all** | FE-PRICE; FE-FAQ | FE-PRICE (Free): "Catch-all email addresses". FE-FAQ: "Catch-all forwarding rules could also be described as "fall-through"." |
| **Stores or only relays** | FE-FAQ, "Where is inbound email for my domain processed and stored, and for how long?" | "All processing and storage happens on our servers in Denver, Colorado, United States." "Email forwarding … Nothing. The message is processed entirely in memory and relayed to the destination; it is never written to disk or to a database." "SMTP error logs (4xx/5xx responses) … The SMTP error, the envelope, and the email headers. Not the message body or attachments. 7 days". |
| **SRS** | FE-FAQ, "How do I set up SRS for Forward Email?" | "We automatically configure Sender Rewriting Scheme ("SRS") – you do not need to do this yourself." |
| **ARC and others** | FE-FAQ, "Do you support email best practices?"; "Do you preserve email authentication headers?" | "Yes. We have built-in support for SPF, DKIM, DMARC, ARC, and SRS across all plans." "ARC: Trusted ARC chain validation from truth source senders (RFC 8617) for DMARC local policy override". |
| What it rejects on the way in | FE-FAQ, "How do you process an email for forwarding?" | "If the message failed DMARC and the domain had a rejection policy (e.g. p=reject was in the DMARC policy), then it is rejected with a 550 error code." "If the sender is not allowlisted and the message has no passing authentication at all (no passing SPF, no passing DKIM, and DMARC not passing), then it is rejected with a 550 error code." |
| Test to yourself | FE-FAQ, "Why am I not receiving my test emails?" | "If you're sending a test email to yourself, then it may not show up in your inbox because it has the same "Message-ID" header." |
| **Send-as through Gmail (paid SMTP)** | FE-FAQ, "How to Send Mail As using Gmail?" | "Important: Google has deprecated this Gmail Send Mail As setup." Steps: "Go to My Account Domains Settings Outbound SMTP Configuration and follow setup instructions"; "Click on Generate Password next to the newly created alias"; "When prompted for "SMTP Server", enter smtp.forwardemail.net and change the port to 465"; "Username" = "the full email address of an alias"; "Select the radio button for "Secured connection using SSL"". |
| Send-as through Gmail's SMTP (legacy free) | FE-FAQ, "What is the legacy free guide for Send Mail As using Gmail?" | "This legacy free guide is deprecated as of May 2023 since we now support outbound SMTP. If you use the guide below, then this will cause your outbound email to say "via forwardemail dot net" in Gmail." "enter smtp.gmail.com and leave the port as 587". |
| Top-level domains | FE-FAQ | See §3.1: the free plan allows only listed extensions; `art` is not listed. |

---

## 4. Zoho Mail, Free plan

Sources (Markdown copies unless noted):
`Z-SUB` = [Zoho Mail subscription plans](https://www.zoho.com/mail/help/adminconsole/subscription.html);
`Z-PRICE` = [Zoho Mail pricing](https://www.zoho.com/mail/zohomail-pricing.html) (HTML);
`Z-FWD` = [Email Forwarding](https://www.zoho.com/mail/help/email-forwarding.html) ("Last updated: July 30, 2026");
`Z-IMAP` = [IMAP and SMTP Configuration details](https://www.zoho.com/mail/help/imap-access.html);
`Z-SMTP` = [SMTP Configuration](https://www.zoho.com/mail/help/zoho-smtp.html);
`Z-LIMITS` = [Rates, limits, and policies](https://www.zoho.com/mail/help/adminconsole/rates-and-limits.html);
`Z-MX` = [Configure Email Delivery](https://www.zoho.com/mail/help/adminconsole/configure-email-delivery.html);
`Z-SPF` = [SPF](https://www.zoho.com/mail/help/adminconsole/spf-configuration.html);
`Z-VERIFY` = [Domain Verification](https://www.zoho.com/mail/help/adminconsole/domain-verification.html);
`Z-CATCH` = [Catch-all Address](https://www.zoho.com/mail/help/adminconsole/catch-all-setup.html).

| Fact | Source | Quoted words |
|---|---|---|
| **Free plan** | Z-SUB; Z-PRICE | Z-SUB: "In Zoho Mail Free plan, you can add up to 5 users to an organization, and host one domain for free with web-only access. And each user gets up to 5 GB of free mail storage." Z-PRICE: "Forever Free Plan * Email hosting for one domain for up to 5 users. 5 GB Mail storage per user. IMAP/ POP/ Active Sync not included." "*Available only in select data centers". |
| **No forwarding on the Free plan** | Z-FWD; Z-SUB | Z-FWD: "For new users who signed up under the Free plan, the Email Forwarding feature is not available." Z-SUB: "A few other features exclusive to only our paid plans include IMAP access to configure external clients in your mailbox, Email Forwarding, Email Routing, ActiveSync, SAML-based SSO integration, and White labeling." |
| No IMAP on the Free plan | Z-IMAP | "For newly signed-up users (Free plan), the IMAP Access feature will not be available." |
| **Not available everywhere** | Z-SUB; Z-FWD | "Please note that our free plan is currently available only in selected data centers and may not be accessible in all regions." Which regions: Not found. |
| Stores the mail | Z-SUB | It is a mailbox: "each user gets up to 5 GB of free mail storage". **(our summary)** Mail is kept in Zoho and read in Zoho's web mail; on the Free plan it cannot be forwarded to Gmail (row above). |
| Message size | Z-LIMITS | "Incoming email size \| 40 MB per message". Pricing table (paid plans): "Attachment limit (Mail) … 30 MB 30 MB 40 MB 40 MB". Free-plan attachment limit: Not found. |
| Domains | Z-LIMITS | "Domains per organization \| Free/trial \| 1 domain". |
| **First paid price** | Z-PRICE | "Mail Lite - 5GB yearly subscription only US$1 per user per month" (default USD list). For GB customers: "Mail Lite - 5GB yearly subscription only £0.80 per user per month". EUR: "€0,90 per user per month". "Applicable local taxes, including VAT, GST, or similar taxes, are charged in addition to the prices displayed". |
| **MX** | Z-MX | "Specify the value in **Name**/ **Host** field as either **@** or leave it **Blank**." "@/ Blank/ Domain name \| mx.zoho.com \| 10"; "mx2.zoho.com \| 20"; "mx3.zoho.com \| 50". "The TLD for the MX record will vary based on the DC in which your data is hosted in Zoho." |
| **SPF** | Z-SPF | "In the **TXT Value** field, enter `v=spf1 include:zohomail.com ~all`." "Ensure that **only one TXT record** starting with `v=spf1` exists." |
| **Verification TXT** | Z-VERIFY | "In the Name/ Host/ Alias/ TXT, enter **@** or leave it blank." "add the Zoho Mail verification hash—zoho-verification=zb********.zmverify.zoho.***." "give it an hour to two to propagate." "It is recommended to delete the TXT records added in your DNS provider's page once the verification is successfully completed". A CNAME method is also offered. |
| Catch-all | Z-CATCH | "A catch-all email account is a user mailbox or group mailbox that captures emails sent to any invalid email addresses of the domain." Whether it is on the Free plan: Not found. |
| Sending from the address | Z-SMTP | "Outgoing Server Settings: (Personal users with an email address as username@zohomail.com and Free Organization users) Outgoing Server Name: smtp.zoho.com Port: 465 Security Type: SSL". **(our summary)** On the Free plan replies are written in Zoho's web mail ("web-only access"); whether the SMTP settings may be used from Gmail on the Free plan is not stated. |
| Top-level domains | — | Not found (pages read). |

---

## 5. Cloudflare Email Routing

Sources: `CF-ER` = [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) (from its llms-full.txt);
`CF-ES` = [Route emails · Cloudflare Email Service](https://developers.cloudflare.com/email-service/get-started/route-emails/) (Markdown copy).

| Fact | Source | Quoted words |
|---|---|---|
| **Needs Cloudflare as the DNS host** | CF-ER | "It is available to all Cloudflare customers using Cloudflare as an authoritative nameserver, meaning Cloudflare manages your domain's DNS records." "Email Routing is available to customers using Cloudflare as an authoritative nameserver." |
| Same, newer product name | CF-ES | "You must be using Cloudflare DNS to use Email Service." |
| **(inference)** | — | The domain's DNS is on Netlify (NS1), not Cloudflare, so Email Routing does not fit without moving the domain's DNS to Cloudflare. |

---

## 6. How a receiving service sits beside the existing Resend set-up

Sources: `RS-MX` = [How to avoid conflicts with your MX records](https://resend.com/docs/knowledge-base/how-do-i-avoid-conflicting-with-my-mx-records);
`RS-RECV` = [Custom Receiving Domains](https://resend.com/docs/dashboard/receiving/custom-domains);
`RS-RECVINTRO` = [Receiving Emails](https://resend.com/docs/dashboard/receiving/introduction);
`RS-INBOX` = [Inboxes](https://resend.com/docs/dashboard/inboxes/introduction);
`RS-INBOXNEW` = [Create inboxes](https://resend.com/docs/guides/inboxes/create-inboxes);
`RS-QUOTA` = [Account quotas and limits](https://resend.com/docs/knowledge-base/account-quotas-and-limits);
`RS-ADD` = [Add and verify a domain](https://resend.com/docs/add-a-domain) (all Markdown copies);
`G-SPFABOUT` = [About SPF records](https://support.google.com/a/answer/10683907) (Google Workspace Admin Help);
`G-SPFSET` = [Set up SPF](https://support.google.com/a/answer/10685031);
`G-GUIDE` = [Email sender guidelines](https://support.google.com/a/answer/81126);
`G-DMARC` = [Set up DMARC](https://support.google.com/a/answer/2466580).

### 6.1 MX on the bare domain versus Resend's MX on `send`

| Fact | Source | Quoted words |
|---|---|---|
| **What Resend's `send` MX is for** | RS-MX | "You need to setup an MX record on `send.example.com` to establish a return-path for bounce/complaint reports from Inbox Providers." |
| **It does not conflict with MX on the bare domain** | RS-MX | "This **won't** conflict because the MX record is for `send.example.com`, not `example.com`. MX records only impact the subdomain they are associated to, so the Resend MX record will not affect your existing records on the root domain." |
| Newer Resend domains | RS-MX | "For domains created after August 2026, Resend may generate CNAME records for sending instead of the MX and TXT pair". "Note that a CNAME record cannot co-exist with any other record on the same subdomain". **(our summary)** This touches only `send.<domain>`, not the bare domain. |
| **(inference)** | — | Adding ImprovMX's (or Forward Email's, or Zoho's) MX records on the bare domain does not change Resend's sending, which uses `send.<domain>` and `resend._domainkey.<domain>`. |

### 6.2 SPF on the bare domain versus Resend's SPF on `send`

| Fact | Source | Quoted words |
|---|---|---|
| **One SPF record per domain name** | G-SPFABOUT; IMX-COMBINE; Z-SPF | G-SPFABOUT: "Each domain can have one SPF record, but the record can specify additional servers and third parties that are allowed to send email from your domain." IMX-COMBINE: "A domain can have only one SPF record". Z-SPF: "Ensure that **only one TXT record** starting with `v=spf1` exists." |
| **A subdomain has its own SPF** | G-SPFSET | "If you use subdomains, you must add an SPF record for each subdomain." "If you are setting up SPF for more than one domain, complete these steps for each domain. Each domain must have its own SPF record." |
| Resend's SPF sits on `send` | RS-NC via `email-sending.md` §2.5 | "Add TXT SPF Record … Enter `send` into the `Host` field". |
| **(inference)** | — | Resend's SPF is on `send.<domain>`; the bare domain has no SPF today. One SPF TXT for the receiving service on the bare domain is the only SPF on that name, so the two do not have to be merged. If a second service later needs SPF on the bare domain, the two must be combined into one record (IMX-COMBINE). |

### 6.3 The DMARC record `v=DMARC1; p=none;`

| Fact | Source | Quoted words |
|---|---|---|
| What `p=none` does | G-DMARC; IMX-DMARC | G-DMARC: "none—Take no action on the message and deliver it to the intended recipient." IMX-DMARC: "p=none Nothing — monitor only. Offers no protection on its own." |
| Forwarded mail is judged by the sender's DMARC, not this domain's | IMX-DMARC | "Forwarded mail is not affected. Forwarding keeps the original sender's address, so it's governed by their domain's DMARC policy, not yours." |
| When to keep `p=none` | IMX-DMARC | "if you also send mail as your domain through other services (a marketing tool, a CRM, Gmail's "send mail as", a website contact form) without setting up SPF/DKIM for them, p=reject will send that mail to spam or block it. If that's you, start with p=none to monitor, confirm every legitimate source passes, then switch to p=reject." |
| Google and Resend on `p=none` | G-GUIDE; RS-DMARC via `email-sending.md` §2.5 | G-GUIDE: "Your DMARC enforcement policy can be set to none." Resend: "we suggest starting with a policy of `p=none;` before moving to a stricter policy." |
| **(inference)** | — | Nothing on the pages read requires the existing `p=none` record to change for receiving. |

### 6.4 Resend's own receiving (found while reading; not one of the three services compared)

| Fact | Source | Quoted words |
|---|---|---|
| Resend can receive at a verified domain | RS-RECVINTRO | "Resend provides all the tools you need to receive emails (commonly called inbound) at a verified domain". Uses listed: "Receiving support emails from users." |
| It needs its own MX; advice when other MX exist | RS-RECV | "Receiving emails requires an extra MX record to work." "If you already have existing MX records for your domain …, we recommend that you create a subdomain … and add the MX record there." "Note that you will *not* receive emails at Resend if the required `MX` record is not the lowest priority value for the domain." |
| Same-priority MX from two services | RS-MX | "If two MX records have the same priority value, this does not mean it will send to both servers. Instead, only one server will be chosen, randomly, per email delivery attempt." |
| Received mail counts against the sending quota | RS-QUOTA | "Transactional emails: daily email quota of 100 emails/day and 3,000 emails/month. This quota includes both sent and received emails." |
| Inboxes | RS-INBOX; RS-QUOTA; RS-INBOXNEW | RS-INBOX: "Create an inbox to manage conversation threads for a single email address, such as a dedicated address for support emails." "Forward received emails to another email address." RS-QUOTA: "Every plan includes 3 inboxes for free." RS-INBOXNEW: "Inboxes are billed separately from the rest of your plan. When you create an inbox in the dashboard, Resend shows what applies to your account." |
| Whether an Inbox forwards every message to Gmail automatically, without code | — | Not found. Resend's "Forward Received Emails" page shows forwarding done by the owner's code on a webhook (`resend.emails.receiving.forward(...)`). |

---

## 7. Gmail: "Send mail as", and forwarded mail marked as spam

Sources (HTML stripped):
`G-SENDAS` = [Send emails from a different address or alias](https://support.google.com/mail/answer/22370) (Gmail Help);
`G-3P` = [Learn about changes to third-party email account support in Gmail](https://support.google.com/mail/answer/17101213) (Gmail Help);
`G-FWD` = [Best practices for forwarding email to Gmail](https://support.google.com/mail/answer/175365) (Gmail Help).

| Fact | Source | Quoted words |
|---|---|---|
| **"Send as" for third-party addresses ends January 2027** | G-SENDAS | "Important: Starting January 2027, Gmail will no longer support the "Send as" feature for third-party email addresses, such as @yahoo.com or @outlook.com. This change does not affect Google Workspace aliases or other Gmail addresses you own." |
| What "third-party" covers | G-3P | "The "Send as" feature allows you to send emails from a different address you own, such as work aliases or non-Gmail accounts. You will no longer be able to send mail from third-party email accounts in Gmail on the web or in the Gmail mobile apps. Gmail-to-Gmail aliases and Google Workspace "Send as" functionality is not affected." "The discontinuation will not impact these addresses, which only applies to third-party, non-Google email accounts." **(inference)** `support@<domain>` forwarded by ImprovMX, Forward Email or Zoho is a non-Google address, so it falls under the change. ImprovMX says so in terms (IMX-ALT: "for third-party addresses like your custom domain"). |
| **New set-ups may already be refused** | G-3P | "Prior to January 2027, we will restrict new configurations of this feature." Timeline: "Q3–Q4 2026 Transition period. "Send as" for third-party accounts, Gmailify, and POP continue to work, but Gmail may restrict new configurations." "January 2027 Gmail will fully remove "Send as" for third-party accounts, Gmailify, and POP." |
| Google's suggested paths | G-3P | "Option 1: Use your provider's native website or app"; "Option 2: Use a desktop mail client Configure a desktop client to connect to your third-party account via IMAP/SMTP"; "What if I rely on "Send as" for my business? We recommend transitioning to a desktop mail client. This client should have IMAP/SMTP support. You can: Use your third-party provider's own interface. Use Google Workspace for a custom domain." |
| **Receiving by forwarding is not affected** | G-3P | "Can I still receive email forwarded from a third-party account? Yes. You can configure your third-party provider to auto-forward messages to your Gmail address. This is independent of Gmail's "Send as" feature and does not affect it." |
| What "Send mail as" requires today | G-SENDAS | "In the "Send mail as" section, click Add another email address." "Enter your name and the address you want to send from." "Click Next Step Send verification." "For school or work accounts, enter the SMTP server (for example, smtp.gmail.com or smtp.yourschool.edu) and the username and password on that account." "Open the confirmation message you got from Gmail." "Check your Spam or Bulk Mail folders for a message from send-as-noreply@google.com." |
| Replies go to Gmail unless set | G-SENDAS | "If you only change the "From" address, replies will go to your original Gmail address by default." |
| **Why forwarded mail can be marked as spam** | G-FWD | "Forwarding email messages can affect email authentication." "Email forwarding can affect message authentication, and forwarded messages often fail SPF authentication. This is why we recommend you always set up DKIM authentication, along with SPF". "Messages that don't pass DKIM are more likely to be sent to spam." "Note: Gmail doesn't automatically authenticate forwarded messages that previously passed authentication. Gmail does its own authentication check on forwarded messages." |
| What Google asks of a forwarder | G-FWD | "Change the envelope sender to reference your forwarding domain." "Make sure your domain's SPF record includes the IP addresses or domains of all servers or services that forward email for your domain." "If forwarded messages from your domain are marked as spam by recipients, future messages from your domain are more likely to be marked as spam." ARC: Not found on G-FWD or G-GUIDE. |
| What Google asks of the Gmail user | G-FWD | "Mark or unmark spam messages: When Gmail incorrectly marks a message as spam or phishing, fix the mistake by following the steps in mark or unmark messages as spam." "To help prevent this, add your non-Gmail address to Gmail's Send mail as setting." (This advice relies on the "Send as" feature being removed for third-party addresses, rows above.) |

---

## 8. What to do, in order (built only from the quotes above)

Which option this checklist follows **(our summary of §2–§5, not a recommendation)**: of the
three services, only ImprovMX's Free plan, on the pages read, both accepts a `.art` domain
(§2.6, `.art` not refused) and forwards to Gmail at no cost (§2.1). Forward Email's free plan does
not list `art` among allowed extensions (§3.1), so it starts at $3/month. Zoho's Free plan does not
forward and has no IMAP (§4). Cloudflare needs Cloudflare DNS (§5).

1. **Sign up at ImprovMX** with the Gmail address that should receive the mail. Free: 1 domain,
   25 aliases, 500 forwarded a day, 50 MB per message (§2.1).
2. **Add the domain** (the bare `<domain>`, not `send.<domain>`). A catch-all alias `*` is created
   by default (§2.3).
3. **Add the alias** `support` → the Gmail address (§2.3 "Catch-all"; the alias field takes the
   part before `@`). Keep or delete the default catch-all as wished.
4. **Find the exact values**: in ImprovMX, the domain's "Settings (cogwheel) → DNS records";
   "Scroll down, you will see your MX and SPF records" (§2.2). Expect two MX and one SPF TXT;
   no verification TXT (§2.2).
5. **Enter them in Netlify DNS**: Domains → the domain → "Add new record" (§1.2).
   - MX: Name `@`; Priority `10`; Value `mx1.improvmx.com`; TTL blank or default (§1.2, §2.2).
   - MX: Name `@`; Priority `20`; Value `mx2.improvmx.com` (§2.2).
   - TXT: Name `@`; Value the "Recommended Value" shown by ImprovMX, e.g.
     `v=spf1 include:spf.improvmx.com ~all` (§2.2).
   - Do **not** type the domain name in the Name field, and do not use the `SPF` record type
     (§1.2 "Why the name field goes wrong"; §2.2 "One SPF record per domain").
   - Leave the existing `send`, `resend._domainkey` and `_dmarc` records as they are (§6.1–§6.3).
6. **Verification.** Wait; Netlify: "up to a few hours" (§1.2); ImprovMX: "up to 24-48 hours …
   but usually happen sooner"; click "Check Again" until the green "Forwarding" badge (§2.2).
7. **Check the records are served**: look up the bare domain's MX and TXT (Google's dig tool,
   §1.2). Both MX values must appear, not just one (§1.3 customer reports). If one is missing after
   the propagation time, ask Netlify support to refresh the zone (§1.3 staff reply).
8. **Test from another account** — not from the destination Gmail account (§2.4 "Testing from the
   same Gmail account"). Or use the dashboard's "Send Test" (§2.4).
9. **If the test does not arrive**: Gmail's Spam folder (§2.4); ImprovMX Logs tab — "If your
   message isn't listed here, it means we haven't received it at all" (§2.4); the MX/TXT lookup
   from step 7; the Name-field mistake (`<domain>.<domain>`, §1.2); the daily 500 limit (§2.1).
   Optionally add a Gmail filter on `To: support@<domain>` with "Never send it to Spam" (§2.4).
10. **Replying as `support@<domain>`.** On ImprovMX Free there is no ImprovMX SMTP (§2.5). Gmail's
    "Send mail as" for a non-Google address ends January 2027 and new set-ups may be refused now
    (§7). Routes the pages name: ImprovMX SMTP (paid, Light $50/year, 750 sends a month) in a
    desktop client such as Thunderbird or Apple Mail (§2.5 "Alternatives"); or Forward Email's
    paid SMTP ($3/month, §3.3); or a full mailbox (Zoho paid, §4). Each needs extra DNS records
    from that provider (for ImprovMX: two DKIM CNAMEs, §2.5).

---

## 9. Comparison (our summary of the quotes; no recommendation)

| | ImprovMX | Forward Email | Zoho Mail Free |
|---|---|---|---|
| Free limits | 1 domain, 25 aliases, 500 forwarded a day, 50 MB a message, 0 sent (§2.1) | Unlimited domains and inbound, 50 MB; forwarding only; **`.art` not allowed on free** (§3.1) | 5 users, 1 domain, 5 GB each, web only; **no forwarding, no IMAP**; "available only in select data centers" (§4) |
| First paid price | Light $50 a year (5 domains, 750 SMTP sends a month); Premium $9 a month (§2.1) | Enhanced Protection $3 a month (§3.1) | Mail Lite US$1 / £0.80 a user a month, yearly only, plus tax (§4) |
| Records needed on the bare domain | MX `mx1.improvmx.com` 10, MX `mx2.improvmx.com` 20, TXT `v=spf1 include:spf.improvmx.com ~all` (§2.2) | MX `mx1`/`mx2.forwardemail.net` priority 0, TXT `v=spf1 a include:spf.forwardemail.net -all`, plus TXT `forward-email=…` (free) or `forward-email-site-verification=…` (paid) (§3.2) | MX `mx.zoho.com` 10, `mx2` 20, `mx3` 50 (region may differ), TXT `v=spf1 include:zohomail.com ~all`, TXT `zoho-verification=…` (§4) |
| Stores mail | Only until forwarded; undelivered mail kept 7 days only if opted in (§2.3) | Forwarding in memory only, never written to disk; error logs 7 days (§3.3) | Yes: it is a mailbox (§4) |
| Catch-all | Yes, created by default (§2.3) | Yes, on Free (§3.3) | Exists; Free-plan availability not found (§4) |
| SRS / ARC | Own SRS; ARC-signs; no own DKIM on forwarded mail since 2026-04-10 (§2.4) | SRS automatic; ARC supported (§3.3) | Not applicable (no forwarding on Free) |
| Send as the address | Paid only via ImprovMX SMTP; free route via Gmail's own SMTP relies on Gmail "Send mail as" (§2.5, §7) | Paid only ($3) via `smtp.forwardemail.net`; free cannot send (§3.1, §3.3) | From Zoho's web mail (§4) |
| TLD restriction | Refuses `.tk .ml .ga .cf .gq` (§2.6) | Free plan: allowlist without `art` (§3.1) | Not found |
| Verification time | "up to 24-48 hours … usually happen sooner" (§2.2) | "Less than 10 minutes" setup; propagation "some time" (§3.2) | TXT: "an hour to two to propagate" (§4) |

Cloudflare Email Routing is left out of the table: it needs Cloudflare as the domain's DNS host
(§5).

---

## Conflicts recorded

| Topic | Source A | Source B |
|---|---|---|
| Does ImprovMX DKIM-sign forwarded mail? | IMX-DKIMFWD: "As of April 10, 2026, ImprovMX no longer adds its own DKIM signature to forwarded email." | IMX-PROC (older processing page): "We sign the email with DKIM further to prevent spoofing." IMX-SELF also says it re-signs only "self-loop" test messages. The dated page is the newer statement. |
| Several records at the Netlify apex | NL-REC: "DNS allows multiple entries for the same name and type"; staff (NL-T135855) shows two MX and two TXT served at an apex | Customers (NL-T135855, NL-T165657, NL-T155222) report only one of several apex TXT/MX records served until staff refreshed the zone |
| Netlify's own records at the apex | NL-REC / NL-G17430: Netlify creates "NETLIFY" alias records | A customer (NL-T165657): "the CNAME record that Netlify created" at the apex. A CNAME at the apex would conflict with MX/TXT (Forward Email FAQ: "Do not add a CNAME record on the root/apex (`@`) itself"); no Netlify page read says Netlify creates one. |
| ImprovMX propagation wording | IMX-NETLIFY: "up to 24-48 hours" | IMX-VALID: "between a few minutes and up to 48 hours … Please allow up to 24 hours" |
| Resend Inboxes cost | RS-QUOTA: "Every plan includes 3 inboxes for free." | RS-INBOXNEW: "Inboxes are billed separately from the rest of your plan." |

## Not found (on the pages read)

- Netlify: a Priority field named in Netlify's own text (only in its API and in ImprovMX's guide);
  any statement that Netlify appends the domain to the Name field; any documented restriction on
  MX or TXT records at the apex beside NETLIFY records; any Netlify documentation of the "only one
  of several records served" problem customers report.
- ImprovMX: a verification TXT (none asked for); any mention of `.art`.
- Forward Email: any mention of `.art` by name (only its absence from the free allowlist).
- Zoho: which data centres or regions offer the Free plan; the Free-plan attachment limit; whether
  catch-all is on the Free plan; whether Free-plan SMTP may be used from Gmail; any TLD
  restriction.
- Cloudflare: any way to use Email Routing without Cloudflare DNS.
- Resend: whether an Inbox can forward every message to Gmail automatically without code.
- Google: anything about ARC on the forwarding or sender-guideline pages; anything about `.art`;
  the exact date in 2026 from which new "Send as" set-ups are refused.

## Could not be read

- The screenshot in Netlify's support guide 178 (an image) showing the Add-record form; the
  field list above is from the guide's text.
- Nothing else failed to download.
