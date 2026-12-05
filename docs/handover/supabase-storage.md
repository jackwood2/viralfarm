# Handover: REQ-TECH-90, project files on Supabase Storage (2026-12-05)

Implementer's running record. Authoritative over nothing. Kept current after every step, so a session
cut off mid-way can be picked up from here.

## State

- Step 1 (reading the code and requirements): done.
- Step 2 (Supabase's documentation for the Storage API): done. Pages read as `.md` copies from supabase.com/docs/guides/storage/...
  (file-limits, standard-uploads, resumable-uploads, serving/downloads, security/access-control, buckets/fundamentals,
  buckets/creating-buckets, management/delete-objects, management/copy-move-objects, debugging/error-codes, production/scaling,
  security/ownership) and the Storage server's source (github.com/supabase/storage, master, src/http/routes/object/*.ts and
  src/storage/object.ts) for what the guides do not say. Key facts: Free plan global file limit 50 MB (Pro 500 GB); move REFUSES
  an existing destination (409 KeyAlreadyExists, from source); list-v2 is flat with a cursor, at most 1000 a page (source);
  bulk delete at most 1000 (guide); no Storage rate limit published (429 from the pooler, 503 SlowDown: error-codes page).
- Step 3 (a live probe of the API on a throwaway bucket `vf-probe-<hex>`, removed afterwards): done. Measured: a bucket
  with `file_size_limit` 60 MB is refused `EntityTooLarge` (the project's global limit is below 60 MB; 50 MB accepted);
  errors come as HTTP 400 with the real status in the body (`{"statusCode":"404","code":"NoSuchKey"}`); HEAD of a missing
  object is a bare 400 (so `size`/`has` use `GET /object/info/...`); Range gives 206, clipped at the end, 416 past it;
  upload without `x-upsert` on an existing key 409 `KeyAlreadyExists`; move onto an existing key 409; copy with `x-upsert`
  overwrites; list-v2 without a delimiter is flat (recursive) with `hasNext`/`nextCursor`; delete of a list ignores
  missing names (200), single delete of a missing one is 404; a signed link works (also with Range) and after its time
  answers 400 `InvalidJWT`; with the publishable key a list answers `[]`, a read "not found", an upload `AccessDenied`;
  `POST /bucket/<id>/empty` is queued (asynchronous); a bucket is deleted only when empty. Read by SQL (read only):
  `storage.objects` and `storage.buckets` have row-level security on and **0 policies** in schema `storage`.
- Step 4 (tests first): written, not yet run. `tests/helpers/storage-standin.ts` (the Storage API stand-in),
  `tests/helpers/project-store-suite.ts` (the store suite, one function), `tests/helpers/projects-on-store.ts` (a worked
  project on any store), `tests/project-store.spec.ts` (suite on the folder and on the stand-in),
  `tests/project-store-supabase.spec.ts` (retries, errors, streaming, links, settings, lib/projects on the store; needs the
  local Postgres), `tests/req-tech-90.spec.ts` (remote only).
- Step 5 (the code): built. `lib/projects/supabase-store.ts`; additions to `store.ts` (`MediaLinkSigner`,
  `MissingObjectError`, `isMissingObject`, `removeProjectFiles`), `read.ts` (`videoLink`, `referenceLink`), `config.ts`
  (`MEDIA_LINK_SECONDS`), `index.ts`; `tools/storage/setup-supabase.ts`. Locally: tests/project-store.spec.ts 22/22,
  tests/project-store-supabase.spec.ts 13/13.
- Step 6 (run the set-up script on the owner's project): done. Bucket `project-files` created, private, 50 MiB per file;
  run again: "unchanged"; run with 60 MiB: refused EntityTooLarge (the project's global limit), bucket left at 50 MiB.
- Step 7: the remote runs. First run 15/17: (1) the batch signing endpoint `POST /object/sign/<bucket>` answers 200 to a
  visitor, with `signedURL: null` and an error for each path (a refusal in a 200; the test now checks the items);
  (2) a link FETCHED before its object was deleted kept serving it from Supabase's CDN (`cf-cache-status: HIT`).
  Probed (throwaway buckets `vf-test-probe2/3-*`, removed): after deletion such a link serves the cached copy for about a
  minute (HIT at 48 s, refused at 68 s), whatever the object's cache-control (no-cache, no-store, max-age=0 alike); a link
  never fetched fails at once; an EXPIRED link fails at its time even when cached (400, `DYNAMIC`) - so MEDIA_LINK_SECONDS
  holds. Supabase's Smart CDN page says deletion invalidates "up to 60 seconds" (Smart CDN: Pro and above) and that an
  expired token's cache entry "persists at the edge until the cache duration expires" - the second is NOT what was measured
  here (Free plan). The delete test now checks both kinds of link and that the fetched one stops within 90 s.
  Second run: 17/17 passed. Remote state checked after: bucket `project-files` only (empty), 0 Auth users.
- Step 8: README updated; tools/ops/run-scheduler.ts takes PROJECT_STORE (projectStoreFromEnv). Done.
- Step 9 (final checks): done. `npm run typecheck` clean. Existing lib/projects tests (24 files with the scheduler and the
  end-to-end) 161 passed, 8 skipped (supabase-remote). Local: project-store 22/22, project-store-supabase 13/13,
  req-tech-90 17 skipped. With SUPABASE_REMOTE_TESTS=1: 22/22, 13/13, 17/17. Remote state after: bucket `project-files`
  only, empty; 0 Auth users.

## Not done (for the next session)

- Counting per creator what is stored and sent (REQ-TECH-90's last sentence): links carry `bytes`, nothing records them.
  Proposed migration (another agent owns supabase/migrations/): a table `project_media_links` (id, creator_id, project_id,
  file_id, bytes, signed_at, expires_at), insert-only for service_role, no grant to API roles; stored bytes per creator can
  already be summed from `project_files.bytes` where `purged_at is null`.
- Deleting a project's rows (the tables refuse deletes): only its files are removed (`removeProjectFiles`).
- RTM row status stays `planned` until a Verifier re-runs it. docs/evidence note proposed in the report.

## What exists in the remote project because of this work

- Storage bucket `project-files`: private, `file_size_limit` 52428800, no allowed-types list, empty. No storage policy.
  To remove it: delete its objects through the Storage API (never by SQL: that orphans the files), then
  `DELETE /storage/v1/bucket/project-files` with the secret key (a bucket is deleted only when empty); the
  `removeBucket` function in tests/req-tech-90.spec.ts does both for a given name.
- Test runs make buckets `vf-test-*` and Auth users `vf-storage-test-*@example.com` and remove them; a run that dies
  leaves them, and the next run of tests/req-tech-90.spec.ts removes them first.
- The probe of step 3 (`vf-probe-*`) was removed; `GET /bucket` listed none after it.

## Sources read (for the evidence note proposed in the report; only the Source curator writes docs/evidence/)

Retrieved 2026-12-05 as `.md` copies: supabase.com/docs/guides/storage/ uploads/file-limits, uploads/standard-uploads,
uploads/resumable-uploads, serving/downloads, security/access-control, buckets/fundamentals, management/delete-objects,
management/copy-move-objects, debugging/error-codes, cdn/fundamentals, cdn/smart-cdn, cdn/purge-cdn-cache. Server source:
github.com/supabase/storage at commit 2ef33f33285f316ec16e2a462d05e67d70b106f5 (2026-12-04): src/storage/object.ts
(moveObject refuses an existing destination; listObjectsV2 caps a page at 1000), src/storage/uploader.ts (each upload a
new version, the row switched in one transaction), src/http/routes/object/*.ts. No published Storage rate limit was found.

## Traps

- Never print `.env` values or the project's reference id; load only the `SUPABASE_*` lines into the process that needs them.
- Other agents have uncommitted work in lib/render, lib/host, worker/, engine/, lib/payments, tests/helpers/payments.ts.
