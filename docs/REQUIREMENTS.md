# REQUIREMENTS — Single Source of Truth

**Project:** ViralFarm — AI channel-farm operator
**Context:** AccelerateME hackathon, Saturday 2026-12-05. Judged in part on commercial track
record — a real closed sale by end of day, not only a working demo.
**Owner:** Jack Wood
**Status:** SKELETON — sections below are structure only, not yet frozen. Do not build against
them until this line is removed.

---

## 0. How to use this document

This file is authoritative. Where any other file, conversation, or AI suggestion conflicts
with it, **this file wins**. If a requirement here is wrong, change it *here first*, then
change the code.

Every requirement has a stable ID (`REQ-XXX-NN`) and a **Source** column — the market/customer
evidence or explicit decision it rests on. A requirement with no source is an opinion, and
should be deleted or promoted with evidence before it's relied on.

**Never silently drop a requirement.** To remove one, move it to §9 (Rejected) with a reason.

### Open assumptions — resolve these before freezing

| # | Assumption | Status |
|---|---|---|
| A1 | First paying customer is findable among people the team already knows (educator/course-creator/side-hustle niche) | ❗ Confirm |
| A2 | Ayrshare (or equivalent) gives usable posting access to at least one real platform within hackathon signup time | ❗ Confirm before build |
| A3 | Stripe test/live mode usable for a real charge on the day | ❗ Confirm |

---

## 1. The commercial anchor

> Build and sell a product in one day. Judged on actually closing a sale, not only on the demo.

What "sold" means for this project (fill in before freezing): __TBD__.

---

## 2. Market and audience

| ID | Requirement | Source |
|---|---|---|
| `REQ-AUD-01` | Primary buyer: __TBD__ | __TBD__ |

---

## 3. Product requirements

### 3.1 Core loop (Day-1)

| ID | Requirement | Source |
|---|---|---|
| `REQ-PROD-01` | __TBD__ | __TBD__ |

### 3.2 Monetization

| ID | Requirement | Source |
|---|---|---|

---

## 4. Scope

### 4.1 Day-1 (must work, must be sellable today)

- __TBD__

### 4.2 Future (designed for, not built Saturday)

- Analytics + AI feedback dashboard
- Team workspaces (multi-marketer Kanban: idea → in progress → ready for review → approved → scheduled)
- Personal face/voice-clone personalization mode

### 4.3 Explicitly out of scope

- __TBD__

---

## 5. Technical requirements

| ID | Requirement | Source |
|---|---|---|

---

## 6. Build and delivery constraints

- __TBD__

---

## 7. Definition of done

### 7.1 Checked automatically

Run `node tools/check-rtm.js`. Every `REQ-ID` below must have a row in `docs/RTM.md` pointing
at a real test, and that test must currently pass.

### 7.2 Checked by hand — a script cannot judge these

- [ ] The demo is genuinely compelling to someone outside the team
- [ ] A real customer actually paid

---

## 8. Evidence pipeline

| ID | Requirement |
|---|---|
| `REQ-EVID-01` | Every market/competitor claim in this document traces to a note in `docs/evidence/`. |

---

## 9. Rejected requirements

_Nothing rejected yet._

---

## 10. Source documents

- `docs/evidence/` — competitor research, customer conversations

---

## 11. Tooling

- `docs/RTM.md` — Requirements Traceability Matrix: `REQ-ID` → test → status
- `tools/check-rtm.js` — mechanically verifies every `REQ-ID` in this file has an RTM row

---

## 12. Agent roles and build discipline

Tomorrow's build is executed by agents in the roles defined in `docs/ORCHESTRATION.md`
(Orchestrator, Implementer, Verifier, Source curator). In short: an Implementer's reported pass
is a claim, not a fact — only the Verifier re-running the test and checking cited evidence in
`docs/evidence/` may mark a `REQ-ID` done in `RTM.md`. See that file for the full discipline and
the failure modes it exists to catch (hallucinated third-party behavior, scope creep, drift
between requirements and code, false-positive done-marking).
