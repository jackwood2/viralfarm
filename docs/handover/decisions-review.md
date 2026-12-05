# Handover: decisions review (2026-12-05)

Task: write `docs/DECISIONS-REVIEW.md` — every decision made without the owner, researched, with a verdict (KEEP /
CHANGE / OWNER MUST CHOOSE / NEEDS A VALUE) and a risk. Read-only otherwise; nothing committed.

## State: DONE

- `docs/DECISIONS-REVIEW.md` complete: summary table (64 entries: 19 KEEP, 27 CHANGE, 12 OWNER MUST CHOOSE, 6 NEEDS
  A VALUE), the ten to settle first, "what production ready still needs" (from RTM Status and the two latest
  Verifier reports), Parts 1 to 7 (money, payments, recovery, operations, security and data, cost and convenience,
  loose ends), and what could not be checked.
- Sources: core docs read directly; helper agents extracted handovers, module READMEs, code constants and their
  composition, older Verifier reports, and provider documentation (Stripe, Anthropic, ElevenLabs, Modal, Supabase,
  Next.js, Postgres, OWASP, AWS, Google SRE, Kubernetes, ICO). Their reports are not stored in files.

## If anyone continues

- Re-check entries that depend on unverified commits (`7006735`, `ce9020a`, `da71a1f`, uncommitted `lib/projects`)
  once a Verifier has judged them.
- Quotes from provider pages came through a summarising fetch tool; check them before copying into `docs/evidence/`.
