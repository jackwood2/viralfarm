# Giving your coding agent read access to a creator's problem (REQ-TECH-94)

For a team member who wants Claude Code (or another coding agent) to help debug a creator's problem. The agent can
**read**; it can never give credits back, block an account, delete or change a setting: a person does those on the
team's page (`/team`, `REQ-PROD-79`).

## What it can read

One door: the command `tools/support/team-read.ts`, which can call only the read functions of the database schema
`team_reads`. Every call is recorded in the team's action log (`team_actions`: you, what, about whom, when).

| Subcommand | What it prints (JSON) |
|---|---|
| `find <creator id, user id or email>` | the creator: ids, email, when created, email confirmed, blocked, plan active |
| `alerts <creator>` | every alert about the creator, and whether and how it was dealt with |
| `reports <creator>` | the agent's and the creator's problem reports (none are raised yet: `REQ-PROD-81` is not built) |
| `turns <creator> [--project <id>]` | each turn: what it was given, how long, how it ended, its cost, the worker's error |
| `tools <creator> [--project <id>]` | each tool the agent used (name, duration, ok or error), each command, container and model call |
| `logs <creator> [--project <id>]` | all of the above and the alerts, in time order, **without content** |
| `charges <creator>` | every entry on the balance, with the provider's cost beside each charge |
| `content <creator> <project>` | ONE project's content: what the creator sent, what they were shown, the conversation's record (the agent's reasoning included), the code versions, and the log lines with tool inputs and commands |

`content` is only for when you need it: **whatever the agent reads is sent to the model's provider** (decision 121: the
team accepts this for debugging). The files themselves (film code, pictures, audio, video) live in Storage, which this
door cannot reach; their names and hashes are in the code versions.

The login behind it is its own database role, a member of `viralfarm_team_reader`, which holds no privilege on any
table: it cannot read a table directly, cannot write anything, cannot read keys or other secrets
(`tests/req-tech-94.spec.ts` checks every table, view and sequence).

## Getting access (the owner does this once per person)

The owner (who holds the database owner's connection, `SUPABASE_DB_URL`) runs, with your Supabase user id (the one you
sign in to the team's page with) and email:

    SUPABASE_DB_URL=... DATABASE_CA_FILE=... \
      node --import tsx tools/support/issue-access.ts --name alice --member <your user id> --email <your email> --by "<owner's name>"

It prints `VF_TEAM_DB_URL=...` **once**: your own connection string, with a password made for you. The owner gives it
to you privately. There is no shared password: each person has their own; the database keeps only its hash.

Keep it in your own environment or password manager, never in the repository or a file in it. You also need the
database's certificate file (`DATABASE_CA_FILE`, `docs/setup/database-certificate.md`).

## Losing access

    SUPABASE_DB_URL=... DATABASE_CA_FILE=... node --import tsx tools/support/revoke-access.ts --name alice

The credential is marked revoked (every read is refused from that moment, even in a session already open), open
sessions are ended where the owner may, and the login is removed. Do this when someone leaves, or if a connection string
may have been seen by anyone else; issue a new one afterwards if needed.

## Pointing Claude Code at it (now: an allowed command)

1. Put the two settings in the shell Claude Code runs in (not in the repository):

       export VF_TEAM_DB_URL='postgresql://vf_agent_alice....'
       export DATABASE_CA_FILE="$HOME/.config/viralfarm/supabase-ca.crt"

2. Allow the command without a prompt each time, in your own `.claude/settings.local.json` (never committed):

       { "permissions": { "allow": ["Bash(node --import tsx tools/support/team-read.ts:*)"] } }

   Leave every other database command un-allowed.

3. Ask, for example: "A creator says their video never arrived. Use `node --import tsx tools/support/team-read.ts`
   (see `docs/setup/team-agent-access.md`) to find creator <email>, read their alerts and the logs of their latest
   project, and tell me what went wrong. Do not read content unless I say so."

What the agent reads is recorded under your name. Decisions (a refund, a block) stay yours, on `/team`.

## Later step (described, not built)

The same reads offered as a tool server (MCP) that Claude Code connects to, so the agent sees typed tools instead of a
command line. It would connect with the same per-person login and call the same `team_reads` functions; nothing about the
database side changes. Not built now.
