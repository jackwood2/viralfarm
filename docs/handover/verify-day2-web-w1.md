# Handover: fork W1 (web app security surface) of the Verifier pass in `verify-day2-web.md`

COMPLETE. Results handed back to the parent.

Scope: web/ (4ef0cd5 + web parts of 7c6ab58): auth, ownership, CSRF, redirects, enumeration, XSS, headers, caching,
webhook route, uploads, secrets in output; mutation of web/server/*.ts, routes and proxy on a copy under tmp/v7-w1/.

## WARNING for the parent and W2
The NAMED test `tests/req-tech-91.spec.ts` calls `ensureBuilt(true, MARKERS)`: it REBUILDS web/.next in place. Running
it at 04:13:17 replaced web/.next (same source). Do not run it while another fork has the app running.

## Tests (each run alone)
- Named: req-prod-39 3/3, req-prod-40 1/1, req-prod-41 5/5, req-tech-91 5/5 pass.
- `tests/web-verify7-surface.spec.ts`: 18 tests, 3 FAULT fail, 15 pass.
- `tests/web-verify7-pages.spec.ts`: 6/6 pass.

## Faults (each fails now)
1. FAULT (low) /auth/callback open redirect: next=/.//evil.example passes safeNext as //evil.example, redirect to
   http://evil.example/ after a valid token_hash (no PKCE verifier needed). Sign-in page path is safe (sanitised twice).
2. FAULT (low) chunked (no content-length) bodies read whole before any limit: the unauthenticated webhook and
   sign-in routes took 256 MB each before answering 413 (also readJson, uploads, new-project form).
3. FAULT (low) a picture ffmpeg cannot decode: the refusal shows ffmpeg's whole command line with /tmp/vf-ref-* paths.

## Risks (tests pass)
Login forgery through a token-hash link; deleted user keeps a session up to the token's hour; session cookie HttpOnly
off, Lax, no Secure from the app; GET /api/projects/:id signs and counts a link with no origin check; email-limit
enumeration (modelled on GoTrue in the test); 10 concurrent 49-MP uploads ran 6 decoders at once (~220 MB each);
no CSP, no HSTS from the app; app pages redirect to sign-in on ANY requireCreator failure (a DB outage looks like
a sign-out).

## Mutation (tmp/v7-w1/mutate.py, results.json, mutate.log): 13 of 21 killed
Survivors: M3 reply secret scan off; M17 DB password not in the scan list; M10, M11, M12 origin check removed from
references, stop, sign-out (SameSite=Lax is the only other guard; no test sends a same-site forgery); M18 media served
as text/html; M6 (equivalent but for fault 1), M8 and M9 (each role check hides the other; both off is killed).

## Clean-up
tmp/v7-w1/build and mut removed (copy with node_modules). Orphaned DBs/roles/temp dirs of the first, aborted mutation
run (dead pids, 04:23-04:26) dropped. No browser, server or worker of W1 left running. No Docker used.
