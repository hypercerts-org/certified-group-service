# Architecture

## System overview

The Certified Group Service (CGS) solves a specific problem in the AT Protocol ecosystem: **how can multiple users collaboratively manage a single atproto repository with access control?**

In standard atproto, each repository is controlled by a single identity (DID). CGS sits between clients and the group's PDS, acting as a governance layer that enforces who can do what. It manages membership, record authorship, API keys, pending ownership transfers, and audit data in its own SQLite databases, then proxies repository writes and blob uploads to the backing PDS using stored credentials.

Clients can call CGS directly or reach it through atproto service proxying:

```
Client ── direct JWT / X-API-Key ──▶ CGS ──▶ Group's PDS
   │                                  │
   └─ user's PDS + atproto-proxy ─────┘

CGS:
  1. AuthVerifier       (JWT, API key, or admin Basic auth)
  2. RbacChecker        (DID → group role)
  3. Scope gate         (API-key scopes, when applicable)
  4. PdsAgentPool       (stored group credentials)
  5. AuditLogger        (authorized operations and denials)
```

## Authentication flow

Authentication depends on the endpoint and credential type:

- **Service-level JWT methods** (`group.register`, `group.import`, and `groups.membership.list`) require `aud` equal to the service DID and do not target an existing group.
- **Group-scoped JWT methods** use the supported form of `aud` equal to the service DID plus an explicit `repo` group selector. Queries, raw-body methods, and bodyless procedures such as `app.certified.group.destroy` read `repo` from the querystring; JSON procedures with a body read it from the body. The deprecated form, where `aud` is the group DID and `repo` is omitted, remains accepted and receives deprecation headers.
- **API-key requests** use `X-API-Key` and require `repo` in the querystring, including for procedures. The key is looked up in the selected group's database before the body is parsed.
- **Operator admin methods** use HTTP Basic auth with `CGS_ADMIN_PASSWORD` and do not use group membership authentication.

For group-scoped JWT-authenticated requests, CGS:

1. **Parses the XRPC method** (NSID) from the request path and verifies the JWT `lxm` matches it.
2. **Verifies the JWT signature** against the issuer's DID document and checks expiration.
3. **Enforces token lifetime**: `exp - iat` must not exceed the 120-second nonce window.
4. **Checks the `jti` nonce** in `nonce_cache`; a reused token is rejected.
5. **Resolves the target group** from `repo` or, for legacy requests, the group-DID `aud`.
6. **Runs RBAC**, and for API keys also checks the key's scopes against the requested operation.
7. **Returns the authenticated caller and resolved group** to the endpoint handler. Service-level JWT methods return the caller without a group target.

## Service proxying

### Proxy targets

Clients may call CGS directly with a service-auth JWT or use the standard atproto proxy path through their own PDS. There are two proxy targets:

- `atproto-proxy: did:plc:GROUP#certified_group` resolves the group's DID document and uses the deprecated group-DID `aud` form.
- `atproto-proxy: did:web:SERVICE_HOST#certified_group_service` resolves CGS's own DID document and uses the supported service-DID `aud` form. The request must also include an explicit `repo` group selector.

For a proxied request, the user's PDS:

1. **Receives** the XRPC request with the `atproto-proxy` header.
2. **Resolves** the DID named by the proxy target through the AT Protocol DID resolution mechanism.
3. **Finds** the matching service entry in that DID document: `#certified_group` for the deprecated group-DID route, or `#certified_group_service` for the supported service-DID route.
4. **Creates** a service-auth JWT signed with the user's signing key (`iss` = user DID, `aud` = the proxy target's DID, `lxm` = NSID).
5. **Forwards** the request to the discovered group service endpoint with the JWT as a Bearer token.
6. **Returns** the group service's response to the client.

### DID document service entries

During `group.register`, CGS adds this service entry to the group's DID document via a PLC operation:

- **id**: `#certified_group`
- **type**: `CertifiedGroupService`
- **endpoint**: the service's public URL (`SERVICE_URL`)

CGS also serves its own `did:web` document at `/.well-known/did.json` with the `#certified_group_service` entry. Imported groups do not receive a DID-document update because CGS does not hold their rotation keys. A stale DID-document cache can temporarily hide the group service entry immediately after registration.

### Nonce cache

The `NonceCache` class manages replay prevention:

- Nonces are stored in the global SQLite database's `nonce_cache` table
- Each nonce has a 120-second TTL
- A cleanup timer runs every 60 seconds to purge expired entries
- The cleanup interval is configurable and properly stopped during graceful shutdown
- Token lifetime is enforced: JWTs where `exp - iat` exceeds 120 seconds are rejected, ensuring tokens cannot outlive the nonce replay window

## Authorization (RBAC)

### Role hierarchy

```
member (0) < admin (1) < owner (2)
```

Roles are compared numerically. A higher level grants all permissions of lower levels.

### Permission matrix

| Operation           | Minimum role | Description                                                  |
| ------------------- | ------------ | ------------------------------------------------------------ |
| `createRecord`      | member       | Create new records in the group repo                         |
| `uploadBlob`        | member       | Upload media/blobs                                           |
| `deleteOwnRecord`   | member       | Delete records you authored                                  |
| `putOwnRecord`      | member       | Edit records you authored                                    |
| `member.list`       | member       | List group members                                           |
| `settings.get`      | member       | Read the group settings                                      |
| `putAnyRecord`      | admin        | Edit another member's record or write at an untracked key    |
| `deleteAnyRecord`   | admin        | Delete any member's records                                  |
| `putRecord:profile` | admin        | Edit the group's profile (`app.bsky.actor.profile` / `self`) |
| `member.add`        | admin        | Add new members                                              |
| `member.remove`     | admin        | Remove members (with restrictions)                           |
| `audit.query`       | admin        | Query the audit log                                          |
| `settings.set`      | admin        | Change the group settings (`membershipVisibility`)           |
| `role.set`          | owner        | Change member roles                                          |
| `group.destroy`     | owner        | Remove the group from the service (account left intact)      |

### Special rules

- **Cannot modify equal or higher roles**: An admin cannot remove another admin; only owners can
- **Cannot assign roles above assignable set**: `member.add` only allows assigning `member` or `admin` — not `owner`
- **Self-removal succeeds for non-owners**: Any non-owner member can remove themselves regardless of role. The owner cannot self-remove — the `CannotRemoveOwner` guard fires before the self-removal path; transfer ownership away first.
- **Erasing badge history needs admin**: `member.remove` with `eraseHistory: true` deletes the member's [membership badge](#membership-badges) awards. Removing someone else already requires admin; for self-removal, which skips the role check, the handler requires the caller's own role to clear `member.remove` (admin) before it erases.
- **Owner role is immutable**: `role.set` rejects both promoting a member to owner (`CannotPromoteToOwner`) and changing an existing owner's role (`CannotModifyOwner`); `member.remove` rejects removing an owner (`CannotRemoveOwner`). Each group has exactly one owner (initially the registrant). Ownership moves only through the dedicated two-phase [`ownershipTransfer.*`](api-reference.md#ownership-transfer) handshake (owner proposes, proposed member accepts) or the operator-only [`admin.setOwner`](api-reference.md#post-xrpcappcertifiedgroupadminsetowner) break-glass endpoint — never through `role.set`.
- **Author-based record ownership**: `putRecord` and `deleteRecord` check the `group_record_authors` table to determine if the caller authored the record, then select the appropriate operation (`putOwnRecord` / `putAnyRecord` vs `putRecord:profile`, `deleteOwnRecord` vs `deleteAnyRecord`). Members can only edit or delete their own records. Writing at an untracked key first requires create access. Without `putAnyRecord` access (including the matching collection `update` scope for API keys), the write is create-only.

### RBAC enforcement

The `RbacChecker` class provides two key methods:

- `assertCan(groupDb, memberDid, operation)` — looks up the member's role, compares against the operation's minimum role, and throws `UnauthorizedError` (not a member) or `ForbiddenError` (insufficient role) on failure. Returns the member's role on success.
- `isAuthor(groupDb, recordUri, memberDid)` — checks if a specific member authored a record.

### Concurrency model

The service runs on Node's single-threaded event loop with a **synchronous**
SQLite driver (`better-sqlite3`, configured in `src/db/sqlite.ts`). Every query
and every `raw.transaction(...)` runs to completion within one event-loop turn —
there is no `await` inside a transaction. **A request handler's database
statements therefore cannot interleave with another handler's mid-transaction;
the only points at which control passes between concurrent handlers are the
`await` boundaries _between_ database calls.**

This is load-bearing for several read-modify-write flows that are safe only
because whole transactions are indivisible.

Indivisible statements are not enough on their own, though: a flow that reads,
validates and then writes across an `await` can still act on state another
handler has invalidated in between. Ownership transfer is the case in point —
`ownershipTransfer.propose` checks the caller is the owner before it writes,
`accept` reads a proposal before it transfers, and `admin.setOwner` invalidates
any proposal before it transfers. Those three and `ownershipTransfer.cancel`
therefore run under a **per-group serialization boundary** (`OwnershipLock`,
`src/transfer/ownership-lock.ts`), which chains each group's ownership
operations so one completes before the next begins. It is an in-process promise queue, consistent with the single-writer
per-group SQLite model; identity and handle resolution stay outside it so no
network call is made while it is held.

`OwnershipLock` is a `PerGroupQueue` (`src/per-group-queue.ts`).
[Membership badge](#membership-badges) writes use a second, separate
`PerGroupQueue`: each group's badge work (flushes, definition checks, re-import
takeover) runs one job at a time, so two jobs never write the same award
concurrently. A membership handler commits its SQLite change first and only then
enqueues a flush, without waiting for it; the queue never holds a membership
call back.

The boundary does not extend to `member.remove` and `role.set`, which mutate
membership and invalidate a proposal whose party changed. `accept` therefore
re-reads its recipient's membership immediately before transferring ownership,
rather than trusting the role check it made earlier in the handler. Nor does the
boundary survive a restart: where two writes must not come apart across a crash,
order them so the harmless half is the one that can be left behind — as
`admin.setOwner` does by clearing the pending proposal before it transfers.

**If this ever moves to an asynchronous driver** (e.g. `node:sqlite` worker
threads, libsql, or a connection pool with genuine parallelism), every such
flow must be re-audited: statements could then interleave mid-transaction, and
the affected paths would need explicit locking or single-transaction
invalidation. The same applies to running more than one process against the same
group database — `OwnershipLock` serializes within one process only.

## Data model

### Global database (`global.sqlite`)

#### `groups`

| Column                   | Type            | Description                                                       |
| ------------------------ | --------------- | ----------------------------------------------------------------- |
| `did`                    | TEXT (PK)       | The group's DID                                                   |
| `pds_url`                | TEXT            | URL of the group's backing PDS                                    |
| `encrypted_app_password` | TEXT            | AES-256-GCM encrypted app password for PDS login                  |
| `encrypted_recovery_key` | TEXT (nullable) | AES-256-GCM encrypted recovery keypair for signing PLC operations |
| `created_at`             | TEXT            | ISO timestamp, defaults to current time                           |

#### `nonce_cache`

| Column       | Type      | Description          |
| ------------ | --------- | -------------------- |
| `jti`        | TEXT (PK) | JWT ID (nonce)       |
| `expires_at` | TEXT      | Expiration timestamp |

Indexed on `expires_at` for efficient cleanup.

#### `member_index`

A reverse index of group membership, populated whenever a member is added, removed, or has their role changed. It backs the cross-group `app.certified.groups.membership.list` endpoint (find every group a DID belongs to), which the per-group databases cannot answer since there is no reverse mapping from member to group.

| Column       | Type      | Description                                  |
| ------------ | --------- | -------------------------------------------- |
| `member_did` | TEXT (PK) | Member's DID (composite PK with `group_did`) |
| `group_did`  | TEXT (PK) | Group's DID (composite PK with `member_did`) |
| `role`       | TEXT      | The member's role in that group              |
| `added_by`   | TEXT      | DID of the member who added this person      |
| `added_at`   | TEXT      | ISO timestamp                                |

Indexed on `group_did`.

### Per-group databases (`data/groups/{hash}.sqlite`)

Each group gets its own SQLite database, named by the SHA-256 hash of the group DID. This provides isolation between groups.

#### `group_members`

| Column       | Type      | Description                             |
| ------------ | --------- | --------------------------------------- |
| `member_did` | TEXT (PK) | Member's DID                            |
| `role`       | TEXT      | `member`, `admin`, or `owner`           |
| `added_by`   | TEXT      | DID of the member who added this person |
| `added_at`   | TEXT      | ISO timestamp                           |

Composite index on `(added_at, member_did)` for efficient paginated listing.

#### `group_record_authors`

| Column       | Type      | Description                      |
| ------------ | --------- | -------------------------------- |
| `record_uri` | TEXT (PK) | AT URI of the record             |
| `author_did` | TEXT      | DID of the member who created it |
| `collection` | TEXT      | Collection NSID                  |
| `created_at` | TEXT      | ISO timestamp                    |

Indexed on `author_did` for authorship lookups.

#### `group_audit_log`

| Column       | Type               | Description                                        |
| ------------ | ------------------ | -------------------------------------------------- |
| `id`         | INTEGER (PK, auto) | Sequential entry ID                                |
| `actor_did`  | TEXT               | DID of the person who performed the action         |
| `action`     | TEXT               | Operation name (e.g. `createRecord`, `member.add`) |
| `collection` | TEXT               | Collection NSID (for record operations)            |
| `rkey`       | TEXT               | Record key (for record operations)                 |
| `result`     | TEXT               | `permitted` or `denied`                            |
| `detail`     | TEXT               | JSON-encoded additional context                    |
| `jti`        | TEXT               | JWT ID for request tracing                         |
| `created_at` | TEXT               | ISO timestamp                                      |

Indexed on `created_at`, `actor_did`, `action`, and `collection` for efficient querying.

#### `group_api_keys`

Stores hashed, long-lived API keys issued by group members. The plaintext key is returned only at creation time.

| Column         | Description                           |
| -------------- | ------------------------------------- |
| `key_ref`      | Non-secret key identifier             |
| `key_hash`     | SHA-256 hash of the key secret        |
| `name`         | Member-supplied label                 |
| `scopes`       | JSON array of canonical scope strings |
| `created_by`   | DID of the issuing member             |
| `created_at`   | Creation timestamp                    |
| `last_used_at` | Best-effort last-use timestamp        |
| `revoked_at`   | Nullable soft-revocation timestamp    |

#### `pending_ownership_transfer`

A single-row table holding the current pending ownership proposal. Expiry is lazy: expired rows are treated as absent when read, and no sweeper is required.

| Column          | Description                                |
| --------------- | ------------------------------------------ |
| `proposer_did`  | DID of the owner who proposed the transfer |
| `recipient_did` | DID of the proposed new owner              |
| `created_at`    | Proposal creation timestamp                |
| `expires_at`    | Proposal expiry timestamp                  |

#### `group_settings`

A single-row table (`id` is always 1) of group-level settings. A group without a row has the defaults.

| Column                            | Description                                                                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `membership_visibility`           | `public` (default), `memberChoice` or `none`                                                                                                                                                                      |
| `membership_badge_definition_cid` | CID of the group's membership badge definition once written or adopted; null until then                                                                                                                           |
| `membership_awards_adopted`       | 1 once the award records already in the repo (from an earlier registration) were taken over, or when there can be none (a registered group, one that predates badges); no row or 0: the takeover still has to run |
| `updated_at`                      | Last change                                                                                                                                                                                                       |

#### `membership_awards`

What each membership badge award in the group's repo should say, and whether the repo has caught up. One row per membership period.

| Column            | Description                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `rkey`            | Record key of the award (a TID, assigned before the first write)                                   |
| `member_did`      | The member                                                                                         |
| `role`            | Role to show in the award's `note`                                                                 |
| `valid_from`      | When the membership began                                                                          |
| `valid_until`     | When it ended; null while open. At most one open row per member (partial unique index)             |
| `created_at`      | The award's `createdAt`                                                                            |
| `cid`             | CID of the last written version; null until written                                                |
| `revision`        | Bumped on every change to what the award should say                                                |
| `synced_revision` | Revision last written to the repo; the award is pending while it is null or below `revision`       |
| `erased`          | 1 when `eraseHistory` asked for the record's deletion; the row is dropped once the delete succeeds |

## PDS proxy layer

### Agent pool

The `PdsAgentPool` manages authenticated connections to each group's PDS:

1. **Lookup**: When a request targets a group, the pool checks its cache for an existing agent
2. **Credential decryption**: If no cached agent exists, the group's `encrypted_app_password` is decrypted from the database using the master encryption key (`ENCRYPTION_KEY`, or `ENCRYPTION_KEY_NEXT` during a [key rotation](deployment.md#rotating-encryption_key))
3. **Login**: An `AtpAgent` is created and logs in with the group's DID and decrypted app password
4. **Caching**: The authenticated agent is cached for subsequent requests
5. **Auto-retry**: The `withAgent()` method wraps operations and automatically retries on `AuthenticationRequired` or `ExpiredToken` errors by invalidating the cache and re-authenticating

### Credential encryption

App passwords are encrypted at rest using **AES-256-GCM**:

- **Key**: 32-byte master key from the `ENCRYPTION_KEY` environment variable. While `ENCRYPTION_KEY_NEXT` is set, startup re-encrypts every stored credential to it and it is used instead; see [Rotating `ENCRYPTION_KEY`](deployment.md#rotating-encryption_key)
- **IV**: 12 random bytes generated per encryption
- **Auth tag**: 16 bytes for integrity verification
- **Storage format**: Base64 encoding of `IV || AuthTag || Ciphertext`

### Blob handling

The `uploadBlob` endpoint accepts the raw request stream and buffers the complete blob in memory before forwarding it to the group's PDS. The XRPC server enforces `MAX_BLOB_SIZE`; the handler then sends the resulting `Buffer` upstream. This is not a streaming transfer to the PDS.

## Audit logging

The `AuditLogger` records every meaningful action in the per-group `group_audit_log` table.

### What gets logged

- All record operations (create, put, delete) — both permitted and denied
- Blob uploads
- Member management (add, remove, including `eraseHistory`)
- Group settings changes
- Role changes
- Ownership-transfer operations and operator ownership reassignment
- API-key creation and revocation, plus denied key-management attempts
- RBAC denials (with the reason for denial)

### Entry structure

Each log entry captures:

- **Who**: `actor_did` — the DID of the person performing the action
- **What**: `action` — the operation name
- **Where**: `collection` and `rkey` — for record-level operations
- **Result**: `permitted` or `denied`
- **Detail**: JSON object with additional context (e.g. `{ memberDid, role }` for member operations, `{ reason }` for denials)
- **Tracing**: `jti` — the JWT ID for correlating with auth logs
- **When**: `created_at` — ISO timestamp

## Membership badges

Code: `src/badges/` (`membership.ts` is the entry point and re-exports the rest). The service publishes membership as
`app.certified.badge.definition` / `app.certified.badge.award` records (from the
[hypercerts lexicon](https://github.com/hypercerts-org/hypercerts-lexicon)) in
the group's own repo, written through the `PdsAgentPool` with the group's
stored credentials. Record shapes and the user-visible lifecycle are in the
[API reference](api-reference.md#membership-badges).

**Desired state in SQLite, repo as a projection.** Membership handlers never
write badge records directly. In the request they only bring
`membership_awards` in line with `group_members` for the DIDs involved — open a
row for a new member, rewrite the role, set `valid_until` on removal, mark rows
`erased` — bumping `revision` on each change (`updateMembershipAwards`).
`member.remove` does this inside the same SQLite transaction as the removal
(`MemberIndex.remove`'s `alsoInTransaction` callback), so a crash cannot keep
one and lose the other. Then they schedule a flush and return: every row whose
`synced_revision` lags its `revision`, or that is marked `erased`, is written
with `putRecord` (or `deleteRecord`). Writes are idempotent because each award's
record key is fixed when its row is created.

**The flush runs in the background**, on the group's badge queue, after the
response. At most one flush per group waits in the queue; a change made while
one runs schedules exactly one more. `membershipBadgeWorkIdle()` resolves once
all queued badge work has settled — tests use it to observe the repo after a
request. The flush re-reads each row immediately before writing it, so a row
changed or erased since the flush started is written as it is now; and a write
that succeeds while the row changed underneath records the revision it wrote,
not the current one, so the newer change is still flushed. A flush starts no
new write once `flushBudgetMs` (60 s) has passed and it has attempted at least
one write; a job at the back of the queue carries on with the rows it had not
reached (never from the first row again, so the chain ends), and other work
queued for the group in the meantime gets its turn. A PDS call cut off by the
flush's own `deadline` counts as stopping for time, so the boot retry hands its
rows on too. A flush from the top that has covered every row pending when it
started — it reached the end of its list, or paused and queued the rest —
claims the group's chain token (`latestFlush`), and a continuation carrying an
older token stops at once, so a group has one live chain however many flushes
paused. One that stopped early (the PDS unavailable, a failed definition
write) claims nothing, and the older chain carries on. While a destroy runs,
every other flush stops before its next write (see Destroy).

**Failures leave rows pending; they never fail the request.** Errors are logged
(`membership badge: ...`), never thrown. Each PDS call is aborted after
`membershipBadgeLimits.callTimeoutMs` (10 s). A flush stops at the first error
that says the PDS is unavailable — a timeout, a transport error, a 5xx, 429 or
401 — and leaves the rest pending; any other 4xx is about that one record, so it
is logged, the row marked, and the flush moves on. A flush that starts from the
top tries marked rows after every other pending row, oldest failure first, so
rows that keep failing cannot hold the rest up. Pending rows are picked up by
the group's next flush: the next membership change, `settings.set`, or the retry the service
runs once at startup (`retryPendingMembershipAwards`, one group at a time, only
groups with pending rows, in the background after `listen`). Each group gets
`bootRetryGroupBudgetMs` from when the pass reaches it, waiting for its queue
included (`runOnQueueBefore`): a group whose queue is still busy at the limit
is left to a flush queued behind the work keeping it busy, which the pass does
not wait for, and a flush that started is cut at the limit. So one slow or hostile PDS delays the rest of the
pass by at most that budget. That retry is not a backfill: it opens no rows.

**Writes swap on the last CID.** Every award and definition write passes `swapRecord` with the CID the service expects at the key (for an award, the one it last wrote, `membership_awards.cid`; `null` for a first write). A call abandoned at its timeout can still commit on
the PDS later; the swap makes that late write fail instead of undoing a newer
one. On `InvalidSwap` the flush re-reads the record and writes once more over
what is there. Not covered: a late first write landing after the row was erased
and its record deleted recreates the record (the next flush does not know of
it).

**Backfill and reconciliation.** `syncMembershipAwards` reconciles every
current member and every DID with an open award, locally, and returns
`{ backfilled, queued }`; in the background it re-verifies the definition (at
most once per `definitionVerifyIntervalMs` per group) and flushes. At most one
sync job waits per group (`syncScheduled`), as for flushes. `settings.set` runs it whenever the resulting visibility is `public`
or `memberChoice`. It is idempotent and is how groups that predate this feature
get all their awards; until then, a member gets one when a membership operation
touches them.

**Visibility `none`** opens no new rows, and the flush never publishes an award
that was not already published. Awards already published stay current: role
changes, ends and erasures are still written, so no published record keeps
claiming something that is no longer true. Switching back runs
`syncMembershipAwards`, which opens the missing rows.

**The definition** sits at a fixed record key, `2222222222222` (the zero TID;
the lexicon requires a TID key), so its URI follows from the group DID. It is
written at `register` / `import` and otherwise before the group's first award.
A record already at that key is adopted only if it is canonical —
`badgeType: "membership"` and `allowedIssuers` exactly the group DID — and
overwritten otherwise; so is one a member wrote (it has a
`group_record_authors` row). Its CID is cached in `group_settings`; a sync reads the
record again, and when the CID changed it bumps the revision of every published
award, so they are rewritten to cite the current CID. The description names the
group by handle, else DID, reduced to bounded plain text (`plainTextName`). It
never reads the group's profile: members can write that.

**Re-import.** An account destroyed and imported again still holds its old
awards. So before the first award write of a group that came in through
`group.import`, the flush lists the repo's `app.certified.badge.award` records
at `at://<group DID>/app.certified.badge.award/<key>` that cite exactly the
group's definition URI, and takes them over (`adoptExistingAwardsLocked`): an open award of a current
member becomes that member's row (replacing an unpublished row opened at
registration), other open awards are ended, ended ones are tracked as they are.
A record with a `group_record_authors` row was written by a member through the
repo endpoints (the service never writes one for its own records): it is
tracked as an erased row, so the flush deletes it and its authorship row. Those
rows go with the per-group database at destroy, so a re-import cannot see
them; destroy deletes such awards first (below). So
is every record of a DID that already has erased rows: an `eraseHistory` made
before the takeover could run covers the records it then finds.
`membership_awards_adopted` makes this a one-time step. Until the listing has
succeeded no award is written, so the owner cannot end up with two open awards.
Only imports need it: `group.register` creates a new account, and a group that
existed before membership badges never had an award written for it by the
service, so `initMembershipBadges` marks a registered group adopted and
migration 006 marks every group that already had members. A missing row means
not adopted, so anything unmarked runs the takeover, which is always safe.
Migration 006 marks a group even where members or apps wrote award records
through the repo endpoints (`group_record_authors` rows in
`app.certified.badge.award`, endorsements mostly): its takeover would have to
list all of them and, past the bounds, would never finish. So awards members
planted before the reserved-record refusals existed stay until the group is
destroyed, or an admin deletes them with `deleteRecord`.

The group's PDS may be hostile (`group.import` accepts any https PDS), so the
listing is bounded. Pages are filtered as they arrive, and of each membership
award only short validated ASCII strings are kept, each copied out of the
response (a substring would keep the whole response alive) — the note is
reduced to the role it names. `retainedBytes` counts what that costs, about
400 bytes for a typical record, whatever the PDS sends. The
bounds: `adoptMaxPages` requests, `adoptMaxListed` records listed (any award,
endorsements included), `adoptMaxRetainedBytes` of kept data (the records,
and the cursors kept to spot a repeat), `adoptBudgetMs`,
a page no larger than requested and a cursor that never repeats. A page refused
for exceeding `MAX_PDS_RESPONSE_BYTES` (4 MiB, which `PdsAgentPool` applies to
every response from a group's PDS via `sizeLimitedFetch`) is requested again
with half the `limit`, down to 1. A failed takeover leaves the rows pending and
backs off (`adoptionBackoff`): after a failed request (timeout, 5xx, unreadable
answer) for `adoptRetryMs`, jittered, up to `adoptRetryAttempts` times in a
row; after a broken bound (`AdoptionLimitError`) or more failures, for
`adoptBackoffMs`, doubling to `adoptBackoffMaxMs`, and starting afresh once
that long has passed since the last back-off ended. When a back-off ends an
unref'd timer schedules a flush, so the takeover is retried without waiting for
a membership change. An imported group that legitimately has more award
records than the bounds can be marked adopted by an operator; see
[Membership badge takeover](deployment.md#membership-badge-takeover).

**Destroy.** `endMembershipAwardsForDestroy` first marks the group retiring:
no new flush or sync is scheduled, a queued sync or registration job does
nothing (a running one does not write the definition once it has read it),
and any other flush — queued or running — checks before each PDS write
(the definition's, between its read and its write; each award's; the re-put
after a swap mismatch), stops, and
does not carry on, so it neither holds the destroy up nor publishes a new
award. Then it queues a job that ends every published open row and flushes
them (`publishedOnly`), then, with the time left, deletes the membership awards
members planted (`deletePlantedAwards`): each untracked award record with a
`group_record_authors` row is read back and deleted (swapping on its CID) if
it cites the membership definition, and its authorship row with it. Those rows
go with the per-group database, so this is the last moment the service can
tell such awards from its own. It stops at the deadline or when the PDS is
unavailable and logs the URIs it left. The `destroyBudgetMs` deadline starts at the call: the
queue is usually free once the write in flight finishes, but if it has not
reached the job by then the job is cancelled, and every PDS call in it is cut
to the time left. A group whose takeover has not run is left alone, without
waiting for the queue: it has published nothing, and running the takeover now
would rewrite the old records it adopts. A takeover listing still in flight
then finds the group retiring or gone when it returns and writes nothing — no
takeover, no back-off, and no reopening of the deleted file (it took its raw
handle before listing). It returns a
teardown: `commit()` after the global transaction retires the group (queued
badge work is dropped, and its life token in `groupLives` with it, so work
still running for it stops even if the DID is imported again meanwhile),
`abort()` if
the transaction failed. `abort()` reopens
each row it ended, in batches of 500, with the member's current role — unless
the row changed since, the member left, or the member left and came back (their
`added_at` differs: the new membership has its own row). A row a membership
change opened meanwhile for a member whose award is reopened was never
published (nothing new is while retiring) and is deleted. Then work resumes.
`initMembershipBadges` at the next registration un-retires the group.

**Reserved records.** `repo.createRecord` / `putRecord` / `deleteRecord` call
`assertNotReservedBadgeRecord` after the RBAC check: the definition key, any
definition with `badgeType: "membership"`, any award citing the group's
membership definition, and any award rkey tracked in `membership_awards` are
refused with `403 ReservedRecord` for every caller, and the denial is audited.
Without this, any member could forge a group-issued membership award, and an
admin could overwrite or delete one behind the service's back.

## Group lifecycle

### Registration and control claim flow

```mermaid
sequenceDiagram
    actor GO
    participant BE as Platform backend<br>on behalf of group owner
    participant PDS as User PDS
    participant CGS as CGS<br/>(Certified Group Service)
    participant ePDS as Group ePDS<br/>(Extended PDS)

    Note over GO,PDS: Already authenticated via OAuth

    BE ->>+ PDS: com.atproto.server.getServiceAuth
    PDS -->>+ BE: JWT for app.certified.group.register
    BE ->>+ CGS: app.certified.group.register
    CGS -->> CGS: create recovery keypair
    CGS ->>+ ePDS: com.atproto.server.createAccount(<br>handle, password, ..., recoveryKey)
    ePDS -->>- CGS: new group DID
    CGS ->>+ PLC: add group_service to new DID doc
    PLC -->>- CGS:
    CGS -->>+ ePDS: createAppPassword
    ePDS -->>- CGS: app password
    CGS -->>- BE: Response

    Note over GO, ePDS: switch email to group owner
    GO ->>+ BE: request setting email<br>for group account
    BE ->>+ PDS: app.certified.group.claimControl<br>atproto-proxy:<br>did:plc:<group DID>#certified_group_service
    PDS ->>+ CGS: app.certified.group.claimControl<br>(proxied)
    CGS -->> CGS: check user is group owner
    CGS ->>+ ePDS: app.certified.admin.group.updateEmail
    ePDS -->>- CGS:
    CGS -->>- PDS:
    PDS -->>- BE:
    BE -->>- GO:
```

1. **Registration**: `group.register` requires a service auth JWT proving the caller controls the `ownerDid`. It then creates a PDS account, generates a recovery keypair (used to sign PLC operations directly instead of relying on the PDS's `signPlcOperation` endpoint), registers a `#certified_group` service endpoint in the group's DID document, stores encrypted credentials and the encrypted recovery key, and seeds the owner.
2. **Database creation**: On startup, CGS loads all groups from the registry and runs per-group migrations for each, creating the group's SQLite database if it doesn't exist.
3. **First owner**: The first owner is automatically seeded into the group's `group_members` table during `group.register`. After that, the owner can manage the group through the API.
4. **Ongoing management**: Owners can promote admins, admins can add/remove members, and all authorized members can interact with the group's repository.

### Import

`group.import` promotes an **existing** PDS account into a group instead of creating one. It shares register's tail (store encrypted credentials, run migrations, seed the owner) but differs at the front:

- The JWT must be signed by the account being imported (`iss` = `groupDid`), not by the prospective owner — the account authorises its own promotion, which an app password alone cannot do (see [Authentication flow](#authentication-flow) and `docs/design/group-import.md`).
- The caller supplies an app password rather than CGS minting one; it is stored encrypted exactly as for registered groups.
- CGS resolves the account's PDS and handle from its DID document (the account may live on a PDS other than `GROUP_PDS_URL`), so the per-group `pds_url` is whatever the DID document advertises.
- No recovery keypair is generated and **no DID-document change is made** — an app password cannot perform PLC operations, and CGS never had genesis control. `encrypted_recovery_key` is left `NULL`, which is how imported groups are distinguished from registered ones in the `groups` table.

### Destroy

`group.destroy` is the service-level inverse: an owner removes the group **from the service** while leaving the underlying PDS account intact (it is not account deletion). It deletes the group's `groups` row and `member_index` entries in a single global-DB transaction, then unlinks the per-group SQLite file; doing the file unlink only after the transaction commits means an interrupted destroy leaves at worst an orphaned file rather than inconsistent global state. Because the per-group audit log is deleted with it, the destroy is recorded in the service's operational log instead.

Destroy is lossy: the per-group DB — including the `group_record_authors` table and the audit log — is gone. The account can be re-imported afterward, but the re-imported group has an empty authorship table, so surviving PDS records are untracked. A caller needs both create and `putAnyRecord` access to update one via `putRecord`. Destroy also leaves the `certified_group` DID-document entry (for `register`ed groups) and the PDS app password in place — the service cannot revoke either. These are the DID/account controller's responsibility. User-facing consequences are spelled out in [api-reference.md](./api-reference.md#post-xrpcappcertifiedgroupdestroy).

## Startup sequence

1. Load and validate configuration via Zod
2. Create structured logger (pino)
3. Ensure `DATA_DIR` exists
4. Open global SQLite database and run global migrations
   - Then check the master key: re-encrypt the stored credentials to `ENCRYPTION_KEY_NEXT` if it is set, otherwise check that `ENCRYPTION_KEY` opens at least one stored app password ([details](deployment.md#rotating-encryption_key))
5. Initialize the per-group database pool
6. Create the DID resolver (`IdResolver` from `@atproto/identity`)
7. Load all managed groups and run per-group migrations
8. Initialize auth (AuthVerifier, NonceCache with 60s cleanup interval)
9. Initialize RBAC checker
10. Create Express app with middleware:
    - `trust proxy = 1`
    - pino-http request logging
    - JSON body parser (skipped for `uploadBlob`)
    - `/health` endpoint
    - All XRPC route handlers
    - XRPC error handler
11. Start listening on configured port
12. Register graceful shutdown handlers (SIGTERM, SIGINT):
    - Stop accepting connections
    - Destroy keep-alive sockets
    - Close server
    - Close all group databases
    - Close global database
