# AGENTS.md

Instructions for AI coding agents working **on this codebase**. This is the
single source of truth; `CLAUDE.md` is a symlink to this file.

**Scope:** this file is exclusively for AI-assisted development of the group
service itself — its internals, conventions, gotchas, and contributor workflow.
It is **not** documentation for users of the service or for developers building
apps on top of it; that audience is served by the XRPC API reference and
integration guide under [`docs/`](docs/). When you add notes here, keep them
contributor-facing.

## Commands

- `pnpm test` — vitest (fork-isolated per file, in-memory SQLite)
- `pnpm dev` — tsx watch
- `pnpm client:generate` — regenerate `packages/certified-group-service/src/` from `lexicons/app/`
- `pnpm client:check` — verify generated bindings freshness, types, build, and tests
- Conventional commits: `feat|fix|chore|refactor|test|docs(scope): message`

## Changesets

Any change a downstream consumer must adapt to — XRPC endpoint/lexicon/shape,
RBAC/auth rule, env var, migration or per-group DB behaviour — **requires a
changeset** (`.changeset/<kebab-name>.md`). Target `'group-service'` for server
changes, `'@hypercerts-org/certified-group-service'` for bindings-package
changes, and both when a lexicon or public XRPC contract changes. Skip only for
internal refactors, tests-only, CI/tooling, and docs-only changes. Follow the
[writing-changesets skill](.claude/skills/writing-changesets/SKILL.md) — read
and apply it, don't write a changeset from memory.

## Terminology

- "group service" (never "GPDS")
- "group's PDS" (never "group PDS")

## Architecture gotchas

- **Per-group databases**: each group DID is SHA256-hashed to a filename (`data/groups/{hash}.sqlite`). No reverse mapping exists — you must know the DID.
- **PDS agent auto-retry**: `PdsAgentPool.withAgent()` silently re-authenticates on 401/expired token and retries once. Don't add your own retry around it.
- **Master key**: every encrypt/decrypt uses `activeEncryptionKey(config)` (`ENCRYPTION_KEY_NEXT ?? ENCRYPTION_KEY`), never `config.encryptionKey` directly. Boot re-keys `groups.encrypted_*` via `src/pds/rekey.ts` when `ENCRYPTION_KEY_NEXT` is set, and otherwise asserts (`assertSecretsReadable`) that `ENCRYPTION_KEY` opens at least one stored app password. The only legitimate direct read of `config.encryptionKey` is the old-key argument in `src/index.ts`.
- **Nonce TTL is 2 minutes**, hardcoded. JWTs with longer expiry can be replayed after the nonce window closes.
- **Blob uploads** read the raw request stream into memory (not streamed to PDS). Route registration order matters: `registerRawRoutes` (uploadBlob) is mounted before `express.json()`, `registerJsonRoutes` after. New raw-stream routes go in `registerRawRoutes`.
- **Owner is created only** at group bootstrap — `group.register` and `group.import` both seed it via the shared `finalizeGroup` (`memberIndex.add(..., 'owner', ...)`) — and is immutable through the member-facing API: `role.set` rejects both promoting to owner and modifying an existing owner, `member.remove` rejects removing an owner, and `member.add` caps at admin. The **one** exception is the operator-only `app.certified.group.admin.setOwner` (HTTP Basic auth, `CGS_ADMIN_PASSWORD`), which reassigns ownership in-process via `MemberIndex.transferOwner` (demotes the old owner to admin; promotes the new owner in place, or adds them as a new owner member if they aren't a member yet — the break-glass case where the incumbent owner is unavailable).
- **Member-initiated ownership transfer** is the accept-to-confirm counterpart (`app.certified.group.ownershipTransfer.{propose,accept,cancel,status}`, `src/api/ownershipTransfer/`). The owner `propose`s an existing member; ownership only moves when that member `accept`s (their auth proves live DID control — the safeguard against handing ownership to a lost account). The must-be-a-member rule on `propose` is policy/fail-fast (single onboarding path), NOT the safety mechanism — `accept` is. `accept` reuses the same `MemberIndex.transferOwner` primitive. State lives in the per-group single-row `pending_ownership_transfer` table (`PendingTransferStore`, `src/transfer/pending.ts`); **expiry is lazy** — `get` filters on `expires_at > now` and there is no sweeper, so a stale proposal simply reads as absent (TTL `PENDING_TRANSFER_TTL_SECONDS` = 7 days). Only the owner and proposed owner can see a pending transfer (`status`); it is deliberately not on `member.list`. **Non-party responses are indistinguishable from "nothing pending"** — `status` returns the same `pending: false`, and `accept`/`cancel` the same `404 NoPendingTransfer`, because a distinct error code would itself disclose that a transfer is in flight. The true reason is audited only on the non-party path: when no proposal exists the handlers return (or throw `NoPendingTransfer`) before any audit write, so a missing entry does not mean the caller was permitted. Don't "improve" these into specific errors. `propose` is owner-only; `accept`/`cancel`/`status` carry a `member` role floor because the proposed owner may be a plain member — the real gate is an in-handler identity check, not the role. **`accept` is JWT-only**: it rejects `authKind === 'apiKey'` with `ApiKeyNotPermitted`, and has no `OPERATION_LXM` entry so the scope cannot be minted onto a key in the first place (belt and braces — either alone would deny). That is what makes "auth proves live DID control" true: an API key is a bearer secret with no cryptographic tie to the DID's signing key, so it outlives the creator's ability to sign as that DID (lost PDS credentials, dead PDS, rotated DID doc) — all invisible to this service. `propose`/`cancel`/`status` stay key-accessible: propose is owner-gated and reversible, cancel is fail-safe, status is read-only.
- **Record authorship is immutable**: `onConflict(...).doNothing()` preserves original author on putRecord. Used to gate cross-author mutations — only admins can `putAnyRecord` or `deleteAnyRecord`; members can only edit/delete records they authored. For untracked keys, `putRecord` first requires `createRecord` access. Unless the caller's role permits `putAnyRecord` and any API key has the matching collection's `update` scope, the handler sends `swapRecord: null` (create-only).
- **Membership badges** (`src/badges/`, imported through the `membership.ts` facade; `records`, `settings`, `pds`, `awards`, `definition`, `takeover`, `flush`, `lifecycle`, `reserved`): `membership_awards` holds what each `app.certified.badge.award` in the group's repo should say; the repo is a projection of it. Handlers change membership first, then call `updateMembershipAwards(ctx, groupDid, { reconcile | erase })`, which does the SQLite bookkeeping, schedules a flush and returns — **PDS writes never run in the request path** and never throw. `member.remove` instead writes the award change inside the removal's own transaction (`MemberIndex.remove(..., alsoInTransaction)` + `recordRemovalInTransaction`) and then calls `scheduleMembershipFlush`. Flushes run on a per-group queue in the background; each PDS call is bounded (`membershipBadgeLimits.callTimeoutMs`), a flush stops at the first timeout/transport/5xx/429/401 and leaves the rest pending, and each row is re-read just before its write. A flush starts no new write after `flushBudgetMs` and queues a job that resumes after the last row it reached (`resume`, never from the top: the chain must end), which stops at once if a newer flush has covered its rows (`latestFlush`: a flush from the top claims the chain only when it reached the end of its list or queued its own continuation, never when it stopped early, so one live chain per group, and an older chain carries on past a newer flush that stopped early — whose own rows then wait for the next trigger, as for any stopped flush; a call cut off by the flush's own deadline counts as a time stop); rows that failed with a per-record 4xx go last in a flush from the top (`failedRows`). Pending rows are retried by the next flush for that group, by `settings.set`, and once at boot (`retryPendingMembershipAwards`, after `listen`; each group bounded by `bootRetryGroupBudgetMs` including the queue wait, via `runOnQueueBefore`) — that is a retry, not a backfill. Tests await `membershipBadgeWorkIdle()` (also done around every test in `tests/setup.ts`). Award rkeys are TIDs fixed when the row is created, so retries overwrite rather than duplicate; the definition lives at the fixed rkey `2222222222222` (the zero TID — the lexicon demands a TID) and is adopted only if canonical (`badgeType: membership`, `allowedIssuers` exactly the group DID). Before an imported group's first award write the flush takes over awards an earlier registration left in the repo (one-time, `membership_awards_adopted`; registered groups and groups that predate badges are marked adopted by `initMembershipBadges` / migration 006 — even where `group_record_authors` has award rows (endorsements: listing them all could never end), so member-planted awards there stay until destroy deletes them (`deletePlantedAwards`, best-effort, while the authorship rows still exist: a re-import's takeover cannot tell them apart) or an admin `deleteRecord` — and a missing row means not adopted, so the safe default is to run it) — bounded, because an imported group's PDS may be hostile (`adoptMaxPages`, `adoptMaxListed`, `adoptMaxRetainedBytes`, `adoptBudgetMs`, cursor checks; `PdsAgentPool` caps responses at 4 MiB and an oversized page is retried with half the `limit`), keeping only records at their canonical URI and copies (`own()`) of short validated fields (never the note, only its role; a kept substring would pin the whole response), never adopting a record that has a `group_record_authors` row (a member wrote it: it is deleted), and adopting a DID with erased rows as erased. A failure backs off (`adoptRetryMs` for failed requests, `adoptBackoffMs` doubling for broken bounds) and an unref'd timer flushes the group when the back-off ends; tests cancel those timers in `tests/setup.ts`. An operator can set the flag by hand for a group with more records than the bounds (`docs/deployment.md`, Membership badge takeover). Award and definition writes pass `swapRecord`. The definition description never reads the group's profile (members can write it). `group.destroy` calls `endMembershipAwardsForDestroy`, which marks the group retiring, ends published awards inside the group's queue within `destroyBudgetMs` counted from the call (queue wait included), and returns a teardown that destroy must `commit()` or `abort()` (reopens what it ended with the current role, dropping unpublished rows opened meanwhile; not for a member who left or was re-added). While a group is retiring only the destroy's own flush (`publishedOnly`) writes: any other flush checks before every PDS write (definition — between its read and put, via `ensureDefinitionLocked`'s `stop` —, award, swap re-put) and stops, and sync/registration jobs do nothing (a running one passes the same `stop`); a group never taken over is not waited for at all, and its takeover listing, if in flight, writes and arms nothing when it returns (it holds its raw handle from before the listing; `commit()` drops the group's life token in `groupLives`, so stale work cannot touch a same-DID re-import). **`repo.createRecord`/`putRecord`/`deleteRecord` refuse membership badge records with `403 ReservedRecord` for every caller** (`assertNotReservedBadgeRecord`, after the RBAC check): the definition key, any `badgeType: membership` definition, any award whose `badge.uri` parses (AtUri, never a regex) to the definition key with the group DID or any handle, any tracked award rkey; an award whose `badge.uri` is not a valid at-uri is `400 InvalidRequest`. A former member's history can be erased only by someone outranking the highest role in their awards (`highestAwardRole`). Don't widen that to the whole award collection — apps write endorsement awards through these endpoints. Any new code path that changes `group_members` must update the awards for the affected DIDs, or they drift until the next sync. Record shapes are tested against the vendored hypercerts lexicons in `tests/fixtures/hypercerts-lexicon/` (keep byte-identical to upstream, hence `.prettierignore`).
- **Profile edits** (`app.bsky.actor.profile` + rkey `self`) use a special operation `putRecord:profile` requiring admin, regardless of authorship.
- **`datetime('now')` is step-stable, not transaction-stable**: each `prepare().run()` maps to a separate `sqlite3_step()`, so two INSERTs in the same transaction can produce different timestamps. When the same timestamp must appear in multiple tables, read it back from the first INSERT and reuse it.
- **Synchronous SQLite is load-bearing for concurrency**: the driver is `better-sqlite3` (sync) on Node's single event loop, so a `raw.transaction(...)` runs to completion without yielding — handlers cannot interleave _within_ a transaction, only at `await` boundaries _between_ DB calls. Several read-modify-write flows depend on this. Indivisible statements are not sufficient on their own, though: a validate-then-write sequence spanning an `await` can still act on state another handler invalidated in between, so the ownership operations (`ownershipTransfer.propose`/`accept`/`cancel` and `admin.setOwner`) run under a per-group serialization boundary — `ctx.ownershipLock.run(groupDid, fn)` (`src/transfer/ownership-lock.ts`), an in-process promise queue per group. Hold it around validation plus mutation only; resolution (network I/O) stays outside. `member.remove`/`role.set` stay outside it, so `accept` re-reads its recipient's membership immediately before `transferOwner`; and because the lock dies with the process, two writes that must not come apart across a crash are ordered so the harmless half survives (`admin.setOwner` clears the pending proposal _before_ it transfers). Don't switch to an async driver (`node:sqlite` worker, libsql, parallel pool), or run several processes against one group DB, without re-auditing these flows. See `src/db/sqlite.ts` and the Concurrency model in `docs/architecture.md`.

## Testing

- `pnpm test` exits after one run (no watch mode). Redirect output to a temp file so you can inspect failures without re-running: `pnpm test > /tmp/test-output.log 2>&1` then read the file.
- `createTestContext(overrides?)` in `tests/helpers/mock-server.ts` — builds a full `AppContext` with in-memory DBs and mocks. Pass `Partial<AppContext>` to override.
- Default mock auth returns `{ iss: 'did:plc:testuser', aud: 'did:plc:testgroup' }`. Override `authVerifier.verify` to test other callers.
- `seedMember(groupDb, did, role)` and `seedAuthorship(groupDb, uri, did, collection)` are the main test helpers.
- Tests run in forked processes — in-memory state resets per file but not per test within a file.

## Testing & Coverage

```bash
pnpm test            # vitest run (fork-isolated, in-memory SQLite)
pnpm test:coverage   # vitest run --coverage — enforces thresholds below
```

Coverage uses the v8 provider (`@vitest/coverage-v8`). Reporters: `text`
(terminal), `html` (`coverage/index.html`), and `lcov` (`coverage/lcov.info`,
uploaded to Coveralls in CI). Configuration lives in `vitest.config.ts`.

The `coverage.include` glob is `src/**/*.ts`. Excluded from the denominator:

- `**/*.test.ts`, `**/*.d.ts` — test and declaration files.
- `src/index.ts` — process bootstrap, no testable logic.
- `src/context.ts`, `src/db/schema.ts` — type-only modules (`interface` /
  `import type`); they emit no runtime code, so v8 reports them as 0% and
  skews the totals.

### Coverage Ratcheting Policy

Coverage thresholds in `vitest.config.ts` must **only ever increase**.
When a PR raises coverage above the current thresholds, ratchet the
thresholds up to the new floor (rounded down to the nearest integer) in the
same PR. This ensures coverage can never regress.

```ts
thresholds: {
  statements: <new floor>,
  branches: <new floor>,
  functions: <new floor>,
  lines: <new floor>,
},
```

**Never lower thresholds.** If a change removes tested code (e.g. deleting a
feature), add tests for other code to compensate.

## Coverage Summary

Thresholds and a reference snapshot below. Run `pnpm test:coverage` for the current test count and coverage:

| Metric     | Coverage | Threshold |
| ---------- | -------- | --------- |
| Statements | 97.37%   | 97        |
| Branches   | 94.41%   | 94        |
| Functions  | 96.52%   | 96        |
| Lines      | 97.37%   | 97        |

### Known gaps (highest impact first)

- **`src/pds/plc.ts` — 4.25%** (lines 51-119). Custom PLC operation helpers:
  DAG-CBOR encode → SHA-256 → secp256k1 sign → base64url. The biggest gap and
  the best low-hanging fruit — these are pure, deterministic functions and are
  **unit-testable** with a fixed keypair (no network). `generateRecoveryKey`
  and the signing/encoding path have no test yet.
- **`src/api/index.ts` — 0%** (lines 1-32). `registerXrpcMethods` is pure
  registration glue that wires each handler into the XRPC server. Integration-
  level, not unit-level — cover it by booting the server in a supertest
  integration test rather than unit-testing the registrar.
- **Migrations — 75-90%.** `down()` / index-drop paths in
  `group/002_audit_indexes.ts` and `group/001_initial.ts` are unexercised.
  Low priority unless rollback is part of the supported flow.

### Guidelines for adding tests

- **Prefer unit tests for pure logic** — crypto (`pds/plc.ts`), RBAC
  (`rbac/`), validation, DB operations. See `src/api/util.test.ts` and
  `src/pds/agent.test.ts` for the established style.
- **Use in-memory / temp SQLite for DB tests.** `createTestContext()` in
  `tests/helpers/mock-server.ts` builds a full `AppContext` with in-memory
  DBs and mocks; `seedMember` / `seedAuthorship` seed fixtures.
- **Do not unit-test route registration glue** (`api/index.ts`) — cover it
  via supertest integration tests that boot the server.
- **Mock external services** (PLC directory, PDS HTTP) rather than hitting the
  network. Default mock auth returns
  `{ iss: 'did:plc:testuser', aud: 'did:plc:testgroup' }`; override
  `authVerifier.verify` for other callers.
- **Keep this summary current** — when you close a documented gap or find a
  new one, update the table and gap list, then ratchet the thresholds.
