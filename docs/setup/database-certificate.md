# The database's certificate (`DATABASE_CA_FILE`)

Every back-end process (the web app, the worker, the scheduler, the remote test files) reaches the Supabase database
over TLS and **checks the server's certificate against a file you give it**, host name included (`lib/db`,
`databaseTls`; libpq calls this `verify-full`). Without the file it refuses to connect to a remote database. This page
says how to get the file and where to point the setting.

## What Supabase says (read 2026-12-05)

- "To verify as well as encrypt, download your server root certificate from Database settings in the Supabase
  Dashboard and point your driver at it. Downloading the certificate on its own changes nothing: the driver has to be
  told to use it, with `sslmode=verify-full` and `sslrootcert` on a connection string, or the equivalent option in your
  library." (supabase.com/docs/guides/database/connecting-to-postgres; `docs/evidence/production-choices.md` 2.8)
- "Download your SSL certificate from Database Settings to `/path/to/prod-supabase.cer`." Then
  `psql "sslmode=verify-full sslrootcert=/path/to/prod-supabase.cer host=[CLOUD_PROVIDER]-0-[REGION].pooler.supabase.com ..."`
  (supabase.com/docs/guides/database/psql): Supabase's own example checks the **session pooler's** host with it.
- Edge Functions page: "Download the SSL certificate from [Database Settings](/dashboard/project/_/database/settings)".
- **No stable public address for the file is documented.** Supabase's pages give the dashboard only (searched with
  Supabase's documentation search, 2026-12-05; `production-choices.md` 2.8: "Downloading the certificate by API: not
  found"). So there is **no fetch script** in `tools/db/`: a script would have to guess an address Supabase does not
  promise to keep.

## What the owner does (once per project, about two minutes)

1. Open the Supabase dashboard, the project, **Database**, **Settings** (Project Settings, Database), section **SSL
   Configuration**, and press **Download certificate**. The file is the project's root certificate (Supabase names it
   like `prod-ca-2021.crt`).
2. Check it is the right one: `openssl x509 -in prod-ca-2021.crt -noout -subject -fingerprint -sha256 -enddate`. Its
   subject should be `CN=Supabase Root 2021 CA` (O=Supabase Inc). For comparison: on 2026-12-05 the project's session
   pooler sent, as the last certificate of its chain, a root with that subject, SHA-256 fingerprint
   `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`, valid until
   26 April 2031 (`openssl s_client -starttls postgres -showcerts`, read by the Implementer; a certificate read from the
   connection itself proves nothing on its own: compare it with the file the dashboard gives).
3. Keep it OUT of the repository (it is not secret, but it belongs to the deployment): for example
   `~/.config/viralfarm/supabase-ca.crt` on this machine, or a mounted file / secret on the host that runs the programs.
4. Set `DATABASE_CA_FILE=<that path>` for every process that talks to the database:
   - this machine: add the line to the root `.env`; `web/scripts/run.mjs` passes it on (it is in the launcher's list for
     the web app and the worker: `DATABASE_CA_FILE`);
   - the scheduler (`tools/ops/run-scheduler.ts`) and any other back-end process: in its environment;
   - the remote test files: in the environment of the test run (below).
5. Never set `DATABASE_TLS_INSECURE=1` on a deployment: it switches the check off (local development only).

When the certificate is renewed (the root above is valid until 2031), download it again and replace the file.

## Running the remote test files with it

    (set -a; . <(grep '^SUPABASE_' .env); set +a; \
     DATABASE_CA_FILE=$HOME/.config/viralfarm/supabase-ca.crt SUPABASE_REMOTE_TESTS=1 \
     npx vitest run tests/supabase-remote.spec.ts)

`tests/helpers/remote-db.ts` gives every remote test file (`supabase-remote`, `web-supabase-remote`, `req-tech-90`,
`req-prod-38-unconfirmed`, `req-tech-94`) the same check as `lib/db`, and passes the setting to the worker and the web app
they start.
