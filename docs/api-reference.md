# API Reference

All XRPC endpoints (except `/xrpc/_health`) require authentication. The liveness endpoint `/health` and the public service DID document `/.well-known/did.json` do not require authentication. The primary mode is a signed service-auth **JWT** in the `Authorization: Bearer <token>` header (below); group-scoped read and write methods additionally accept a long-lived, scope-limited **API key** in the `X-API-Key` header (see [Authenticating with an API key](#authenticating-with-an-api-key)). The JWT must include:

- `iss` — the caller's DID
- `aud` — the **service DID** (its standard RFC 7519 meaning: the audience is the service receiving the request)
- `lxm` — the XRPC method being called
- `jti` — a unique nonce (each token can only be used once)
- `exp` — expiration timestamp

## Two ways to send a request

A client reaches the service by one of two routes, referred to throughout this reference:

- **Non-proxied call** — the client fetches a service-auth token from the user's PDS (`com.atproto.server.getServiceAuth`), then sends the XRPC request to the group service itself with that token in the `Authorization` header. The client chooses the `aud` it requests.
- **Proxied call** — the client sends the request to the user's PDS with an `atproto-proxy` header; the PDS forwards it to the group service. The PDS chooses `aud` (the DID being proxied to), not the client. This is the standard AT Protocol pattern.

The user's PDS signs the token in **both** cases; the routes differ in who chooses `aud` and who sends the final request to the group service.

## Determining the service DID

The service DID — the value of `aud` — is found in two steps:

1. **Find the service URL.** A group's DID document carries a `certified_group` service entry whose `serviceEndpoint` is the service URL. Resolve the `groupDid` and read that entry. This is the only on-protocol link from a group to the service hosting it (`register` / `import` return the `groupDid`, not the service DID). **Caution:** immediately after `register`, a freshly created group's DID document may still be cached (by your resolver or an intermediary PDS) in its initial form, before the `certified_group` entry was added — so the entry can be transiently absent. If it is missing right after registration, retry with a forced refresh / after a short delay rather than treating the group as having no service.
2. **Derive the service DID** from that URL's host: a `did:web` formed by stripping the scheme — `https://group-service.example.com` → `did:web:group-service.example.com`. This is pure string manipulation, no further lookup.

A **non-proxied** call sets this value as the JWT `aud` directly. On a **proxied** call the client never sets `aud` itself — the PDS does — so the value is supplied differently; see [How `aud` is set on a proxied call](#how-aud-is-set-on-a-proxied-call).

## How `aud` is set on a proxied call

On a proxied call the PDS sets `aud` to **the DID in the `atproto-proxy` header** (`<did>#<service-id>`), then resolves that DID's document and forwards to its service endpoint. So the client controls `aud` only by choosing which DID it proxies to:

- **Proxy to the service DID** (`atproto-proxy: <serviceDid>#certified_group_service`): the PDS resolves the service's own `did:web` document at `/.well-known/did.json`, forwards, and mints `aud` = the service DID. This is the supported form.
- **Proxy to the group DID** (`atproto-proxy: <groupDid>#certified_group`): the PDS resolves the group's document and mints `aud` = the group DID — the deprecated legacy form (see [Legacy `aud` = group DID form](#legacy-aud--group-did-form-deprecated)).

The two service ids differ because they live in different documents: `certified_group_service` is the entry in the **service's** `did:web` document; `certified_group` is the entry in a **group's** document.

Either way the PDS delivers `aud` **bare** (`did:web:<host>`, no fragment). The service also accepts the fragment-qualified `did:web:<host>#certified_group_service` for forward-compatibility (some PDS versions will stop stripping the fragment), and rejects a fragment naming a different service.

## Targeting a group

Group-scoped methods name their target group with an explicit `repo` field — an `at-identifier` (a handle **or** a DID), resolved to the group DID server-side. The JWT `aud` is the service DID. Where `repo` goes depends on the method kind:

- **Query methods** (`member.list`, `audit.query`, `settings.get`) and **raw-body / body-less methods** (`repo.uploadBlob`, `group.destroy`) read `repo` from the **querystring** (`?repo=<handle-or-did>`).
- **JSON-body procedures** (`createRecord`, `putRecord`, `deleteRecord`, `member.add`, `member.remove`, `role.set`, `settings.set`) read `repo` from the request **body**.

`repo` is the group selector itself; the service enforces authorization per-group via RBAC (membership/role), so a caller can only act on groups they already hold a role in. A `repo` that names no registered group is rejected with `401 Unknown group`; a handle that does not resolve is rejected with `401 Could not resolve repo to a DID`. The `repo` value is **not** covered by the JWT signature — the service-auth JWT signs only `iss`/`aud`/`exp`/`lxm`/`jti`, matching standard atproto, which never signs the resource. See `docs/design/aud-deprecation.md` for the security rationale.

Cross-group endpoints under `app.certified.groups.*` and the group-lifecycle methods `register` / `import` target the service itself (`aud` = service DID) and take no `repo`.

## Legacy `aud` = group DID form (deprecated)

A transitional form remains accepted during the migration window: set the JWT `aud` to the **group DID** (omitting `repo`). This is **deprecated** (issue [#27](https://github.com/hypercerts-org/certified-group-service/issues/27)) and will be removed in a later release once clients migrate.

|                    | Legacy (deprecated)          | New (supported)     |
| ------------------ | ---------------------------- | ------------------- |
| Group named by     | JWT `aud`                    | explicit `repo`     |
| JWT `aud`          | the **group** DID            | the **service** DID |
| `repo` field       | absent                       | present             |
| Deprecation header | `Deprecation: true` + `Link` | none                |

`repo` and the service-DID `aud` change **together**: for a query, sending `repo` with `aud` = a group DID is rejected with `jwt audience does not match service did` — there is no half-migrated state. Responses on the legacy path carry RFC 8594 headers (`Deprecation: true` + a `Link`); no `Sunset` date is set yet.

For the full migration walkthrough (per-method `repo` placement, direct vs proxied, detecting un-migrated calls) see [`aud-migration.md`](./aud-migration.md); for the design rationale see [`design/aud-deprecation.md`](./design/aud-deprecation.md).

## Authenticating with an API key

As an alternative to a per-request service-auth JWT, any group member can issue a long-lived **API key** for themselves (see [API key management](#api-key-management)). A backend authenticates by sending the key in the `X-API-Key` header instead of `Authorization: Bearer`:

```text
X-API-Key: cgsk_<keyRef>.<secret>
```

The group is named with `repo` on the **querystring** (`?repo=<handle-or-did>`). Unlike the JWT path, an API-key request must put `repo` on the querystring **even for procedures** (e.g. record writes): API-key auth resolves and authenticates against the group before the JSON body is parsed, so a body `repo` is invisible at authentication time. Omitting the querystring `repo` is rejected with `401 Missing repo for API-key request`. If a procedure body _also_ carries a `repo`, it must resolve to the same group as the querystring — a mismatch is rejected (`400`), since the key was authenticated against the querystring group and cannot be redirected to another. There is no `aud`, no nonce, and no 2-minute lifetime: the key is valid until revoked. A key is constrained by its granted **scopes** _and_ by the role of the owner that issued it; a request outside the key's scopes is rejected with `403`.

```bash
curl "https://group-service.example.com/xrpc/app.certified.group.member.list?repo=did:plc:group123" \
  -H "X-API-Key: cgsk_ab12cd34.Zlen…"
```

## Health check

### `GET /health` / `GET /xrpc/_health`

Returns service health status. No authentication required. Both paths return
the identical body; `/xrpc/_health` exists for parity with the upstream PDS
convention.

**Response:**

```
200 OK
```

```json
{ "status": "ok", "service": "group-service", "version": "0.1.0+90d10b96" }
```

The `version` is resolved from the `CGS_VERSION` env var, a build-time
`.cgs-version` file, or `package.json` (in that order). When the global
database is unreachable, both endpoints return `503` with
`{ "status": "error", "message": "database unreachable" }`.

---

## Group lifecycle

These procedures create, import, and remove groups. `register` and `import` are **service-scoped**: they target the service itself (JWT `aud` = the service DID) and take no `repo`, because they are not acting on an existing group — `register` creates one, `import` adopts one. The examples below show them as non-proxied calls, which is the simplest way to invoke a service-scoped method; they could also be reached by proxying to the service DID (`certified_group_service`), since that does not depend on a group existing. `destroy` operates on an existing group.

### `POST /xrpc/app.certified.group.register`

Create a new group: provision a fresh account on the group's PDS and seed the caller-named owner.

**Authentication:** service-level (JWT `aud` = service DID). The JWT `iss` must equal `ownerDid`.

**Request body:**

```json
{
  "handle": "mygroup",
  "ownerDid": "did:plc:owner123",
  "email": "owner@example.com"
}
```

`handle` is the short name (combined with the PDS hostname to form the full handle); `ownerDid` is seeded as the immutable owner and must match the JWT `iss`; `email` is optional (a recovery email enabling the forgot-password flow for credible exit).

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "handle": "mygroup.pds.example.com"
}
```

Once the group exists, the service queues the writes of its [membership badge](#membership-badges) definition and the owner's award to the group's repo. They run in the background after the response; a failure is logged and does not fail the registration.

The generated primary account password is not returned by the service. If the owner needs an account-level recovery path, supply a real recovery email and use the PDS's recovery flow; the CGS owner role alone does not prove control of the underlying PDS account.

**Errors:**

| Code | Name                   | Description                                   |
| ---- | ---------------------- | --------------------------------------------- |
| 400  | InvalidRequest         | Missing/invalid fields                        |
| 401  | AuthenticationRequired | Missing or invalid JWT, or `iss` ≠ `ownerDid` |
| 409  | HandleNotAvailable     | The handle is already taken                   |
| 409  | GroupAlreadyRegistered | A group already exists for this account       |

### `POST /xrpc/app.certified.group.import`

Promote an **existing** PDS account into a group (the sibling of `register`, reusing an account rather than creating one).

**Authentication:** service-level (JWT `aud` = service DID). The JWT `iss` must equal `groupDid` — the account being imported signs the request; the prospective owner does not. An app password cannot mint such a JWT, so this proves control of the account beyond merely holding its app password. See `docs/design/group-import.md` (the "Auth model" decision) for the rationale.

**Request body:**

```json
{
  "groupDid": "did:plc:existing123",
  "appPassword": "abcd-efgh-ijkl-mnop",
  "ownerDid": "did:plc:owner123"
}
```

`groupDid` is the existing account's DID; `appPassword` is an app password for it, stored encrypted so the service can act on its behalf; `ownerDid` is seeded as owner. `ownerDid` is **not** separately authenticated and may differ from `groupDid`. The service resolves the account's PDS (which must be `https`) and handle from its DID document — there is no `handle` input.

**Response (200):**

```json
{
  "groupDid": "did:plc:existing123",
  "handle": "existing.pds.example.com"
}
```

**Errors:**

| Code | Name                   | Description                                                              |
| ---- | ---------------------- | ------------------------------------------------------------------------ |
| 400  | InvalidRequest         | Missing/invalid fields, unresolvable DID, or a non-`https` PDS endpoint  |
| 401  | AuthenticationRequired | Missing/invalid JWT, or `iss` ≠ `groupDid`                               |
| 401  | InvalidAppPassword     | App password is wrong/revoked, or the account is not on the resolved PDS |
| 409  | GroupAlreadyRegistered | A group already exists for this account                                  |

As with `register`, the service then writes the group's [membership badge](#membership-badges) definition and the owner's award in the background. An account imported again after a `destroy` keeps its old records: the service reuses a membership definition already at the key if it is the group's own (`badgeType: "membership"`, `allowedIssuers` exactly the group DID), and before its first award write it takes over the membership awards already in the repo, so the owner keeps one open award instead of getting a second. See [Membership badges](#membership-badges).

Unlike registered groups, the service holds **no recovery key** for an imported account (the owner's own credentials are their credible exit), and `import` does not modify the account's DID document.

### `POST /xrpc/app.certified.group.destroy`

Remove the group from the service.

**Required role:** owner

The service-level inverse of `register` / `import`: it removes the group's stored credentials, membership, and per-group data from the service. It does **not** delete the underlying PDS account — the DID, handle, records, and blobs all continue to exist and remain publicly readable on the group's PDS. Destroy is a **service-governance deletion, not account or data deletion**; if you also want to tear down the account, do that separately against its PDS.

Destroy is **lossy and irreversible.** The per-group database — the member roster, the record-authorship table, and the entire audit log — is deleted outright. Read the caveats below before calling it.

- **Re-import works, but loses history.** Because the account survives, you can `app.certified.group.import` it again afterward — but the re-imported group starts with an empty authorship table. Records left on the PDS have no authorship entry: a `putRecord` caller without `putAnyRecord` access can only create at an unused `rkey`, not replace a surviving record. A caller with `putAnyRecord` access may update an untracked record. Re-import resurrects the account, not the group's governance state.
- **Export the audit log first.** The audit log is readable via `app.certified.group.audit.query` only while the group lives. Once destroyed it is gone, and the destroy itself is **not** written to it (the log is deleted in the same operation) — only to the service's operational log. If you need a durable governance record, export it before destroying.
- **The DID document still advertises the service.** For groups created via `register`, the `certified_group` service entry added to the group's DID document is **not** removed by destroy. A client or PDS may still route requests to the service, which will answer that the group is unknown. Removing that entry is the DID controller's responsibility.
- **Membership badges are ended, not deleted — best-effort.** Before it drops the group's data, destroy sets `validUntil` on every _published_ open [membership badge](#membership-badges) award, the owner's included, so none keeps claiming a membership the service no longer governs. An award that was never published is not published now, and a member added while destroy runs gets none: badge writes already under way for the group stop after the one in flight. This takes at most about 30 seconds, counted from the call and including the wait for that write: if it is still running at the limit, destroy ends nothing; if the group's PDS is down or slow, the awards it could not end stay open. Either way destroy goes ahead, and the service logs what it left (`membership badge: group destroyed with award writes still pending`, or `… before its badge queue was free; awards not ended`). A re-imported group whose old awards were never taken over (below) has published none, so nothing is ended. In the same pass, with the time left, destroy deletes the membership awards members planted through the repo endpoints before they refused them — each award record a member wrote is read back and deleted if it cites the group's membership definition — because once the group's data is gone nothing tells them from the service's own. Any it could not check is logged with its URI (`… before every award record members wrote was checked …`): delete those by hand. If destroy itself then fails, the awards it ended are reopened with the member's current role, except those of members who left meanwhile; a member who left and came back keeps the new award that came with it.
- **Ended awards stay in the repo as history.** A member's can be erased before destroying (`member.remove` with `eraseHistory: true`); the owner's cannot, because the owner cannot be removed, so the owner's award always remains as ended history. A later re-import takes the old awards over rather than duplicating them.
- **The app password is not revoked.** Destroy deletes the service's encrypted copy of the group-service app password but does **not** revoke it at the PDS — the service intentionally lacks full account access and cannot. The credential stays valid until the account controller revokes it directly; do so if old copies or backups are a concern.

**Request body:** none. The target group is named by the `repo` querystring parameter (`?repo=<handle-or-did>`), with JWT `aud` = service DID.

> The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Response (200):**

```json
{
  "groupDid": "did:plc:group1"
}
```

**Errors:**

| Code | Name                   | Description                                            |
| ---- | ---------------------- | ------------------------------------------------------ |
| 401  | AuthenticationRequired | Missing or invalid JWT                                 |
| 401  | Unknown group          | `repo` names no registered group (or fails to resolve) |
| 403  | Forbidden              | Caller lacks the owner role                            |
| 404  | GroupNotFound          | The group is not registered on the service             |

---

## Record operations

These endpoints proxy requests to the group's backing PDS after authentication and authorization.

Each record operation accepts both the standard AT Protocol NSID and a custom alias. For example, `com.atproto.repo.createRecord` and `app.certified.group.repo.createRecord` are interchangeable. The custom NSIDs are useful when the client's PDS needs an explicit lexicon to route via `atproto-proxy`.

### `POST /xrpc/com.atproto.repo.createRecord`

Alias: `POST /xrpc/app.certified.group.repo.createRecord`

Create a new record in the group's repository.

**Required role:** member

The target group is named by the `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "collection": "app.bsky.feed.post",
  "rkey": "optional-record-key",
  "record": {
    "$type": "app.bsky.feed.post",
    "text": "Hello from the group!",
    "createdAt": "2026-01-15T12:00:00Z"
  }
}
```

Optional `swapCommit` (CID): the write is refused with `400 InvalidSwap` unless it equals the group repo's current commit. It is repo-wide, so any other member's write makes it stale; for per-record checks use `swapRecord` on `putRecord`/`deleteRecord`.

**Response (200):**

```json
{
  "uri": "at://did:plc:group123/app.bsky.feed.post/3abc123",
  "cid": "bafyrei..."
}
```

**Errors:**

| Code | Name                   | Description                                                                                                                                                                                                                                              |
| ---- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401  | AuthenticationRequired | Missing or invalid JWT                                                                                                                                                                                                                                   |
| 401  | Unknown group          | `repo` names no registered group (or fails to resolve)                                                                                                                                                                                                   |
| 400  | InvalidSwap            | `swapCommit` did not match the current commit                                                                                                                                                                                                            |
| 403  | Forbidden              | Caller lacks member role                                                                                                                                                                                                                                 |
| 400  | InvalidRequest         | An `app.certified.badge.award` whose `badge.uri` is not a valid at-uri (see [Reserved records](#reserved-records))                                                                                                                                       |
| 403  | ReservedRecord         | The write would forge a [membership badge record](#reserved-records): a definition at `rkey` `2222222222222` or with `badgeType: "membership"`, an award citing the group's membership definition, or an explicit `rkey` of an award the service manages |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/com.atproto.repo.createRecord \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "collection": "app.bsky.feed.post",
    "record": {
      "$type": "app.bsky.feed.post",
      "text": "Hello from the group!",
      "createdAt": "2026-01-15T12:00:00Z"
    }
  }'
```

---

### `POST /xrpc/com.atproto.repo.putRecord`

Alias: `POST /xrpc/app.certified.group.repo.putRecord`

Update an existing record or create one at a specific key.

**Required role:** Depends on context:

| Scenario                                                                | Operation           | Required role |
| ----------------------------------------------------------------------- | ------------------- | ------------- |
| Updating `app.bsky.actor.profile` with rkey `self`                      | `putRecord:profile` | admin         |
| Updating a record you authored                                          | `putOwnRecord`      | member        |
| Updating another member's record                                        | `putAnyRecord`      | admin         |
| Writing at an untracked key with `putAnyRecord` access                  | `putAnyRecord`      | admin         |
| Writing at an untracked key without `putAnyRecord` access (create-only) | `createRecord`      | member        |

A missing authorship entry does not prove that the PDS key is unused. On this path, CGS first requires `createRecord` access. It uses `putAnyRecord` only when the caller's role permits it and, for API keys, the key has a matching `repo:<collection>?action=update` scope; otherwise it sends `swapRecord: null`, making the write create-only. API keys need the collection's `create` scope on this path in either case.

The target group is named by the `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "collection": "app.bsky.feed.post",
  "rkey": "3abc123",
  "record": {
    "$type": "app.bsky.feed.post",
    "text": "Updated post content",
    "createdAt": "2026-01-15T12:00:00Z"
  }
}
```

Optional `swapRecord` (CID, or `null` for create-only: refused if a record already exists at the key) and `swapCommit` (CID). A mismatch is refused with `400 InvalidSwap` and nothing is written. `swapCommit` is repo-wide, so any other member's write makes it stale.

**Response (200):**

```json
{
  "uri": "at://did:plc:group123/app.bsky.feed.post/3abc123",
  "cid": "bafyrei..."
}
```

**Errors:**

| Code | Name                   | Description                                                                                                                                                                                                                           |
| ---- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401  | AuthenticationRequired | Missing or invalid JWT                                                                                                                                                                                                                |
| 401  | Unknown group          | `repo` names no registered group (or fails to resolve)                                                                                                                                                                                |
| 400  | InvalidSwap            | `swapRecord` / `swapCommit` check failed (stale CID, or `swapRecord: null` on an existing key); nothing written                                                                                                                       |
| 403  | Forbidden              | Caller lacks required role for this operation                                                                                                                                                                                         |
| 400  | InvalidRequest         | An `app.certified.badge.award` whose `badge.uri` is not a valid at-uri (see [Reserved records](#reserved-records))                                                                                                                    |
| 403  | ReservedRecord         | The write targets a [membership badge record](#reserved-records): the definition key `2222222222222`, a definition with `badgeType: "membership"`, an award citing the group's membership definition, or an award the service manages |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/com.atproto.repo.putRecord \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "collection": "app.bsky.actor.profile",
    "rkey": "self",
    "record": {
      "$type": "app.bsky.actor.profile",
      "displayName": "Our Group",
      "description": "A collaborative group account"
    }
  }'
```

---

### `POST /xrpc/com.atproto.repo.deleteRecord`

Alias: `POST /xrpc/app.certified.group.repo.deleteRecord`

Delete a record from the group's repository.

**Required role:**

| Scenario                         | Operation         | Required role |
| -------------------------------- | ----------------- | ------------- |
| Deleting a record you authored   | `deleteOwnRecord` | member        |
| Deleting another member's record | `deleteAnyRecord` | admin         |

The target group is named by the `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "collection": "app.bsky.feed.post",
  "rkey": "3abc123"
}
```

Optional `swapRecord` (CID) and `swapCommit` (CID). A mismatch is refused with `400 InvalidSwap` and the record is kept. `swapCommit` is repo-wide, so any other member's write makes it stale.

**Response (200):**

```json
{}
```

**Errors:**

| Code | Name                   | Description                                                                                                                      |
| ---- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 401  | AuthenticationRequired | Missing or invalid JWT                                                                                                           |
| 401  | Unknown group          | `repo` names no registered group (or fails to resolve)                                                                           |
| 400  | InvalidSwap            | `swapRecord` / `swapCommit` check failed (stale CID); nothing written                                                            |
| 403  | Forbidden              | Caller lacks required role                                                                                                       |
| 403  | ReservedRecord         | The record is a [membership badge record](#reserved-records): the definition at `2222222222222`, or an award the service manages |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/com.atproto.repo.deleteRecord \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "collection": "app.bsky.feed.post",
    "rkey": "3abc123"
  }'
```

---

### `POST /xrpc/com.atproto.repo.uploadBlob`

Alias: `POST /xrpc/app.certified.group.repo.uploadBlob`

Upload a blob (image, file, etc.) to the group's PDS.

**Required role:** member

The request body is the raw blob bytes, so the target group is named by the `repo` querystring parameter (`?repo=<handle-or-did>`), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request:**

- Send the raw binary data as the request body
- `Content-Type` header must match the blob's MIME type
- `Content-Length` header is required

**Response (200):**

```json
{
  "blob": {
    "$type": "blob",
    "ref": { "$link": "bafyrei..." },
    "mimeType": "image/png",
    "size": 123456
  }
}
```

**Errors:**

| Code | Name                   | Description                                            |
| ---- | ---------------------- | ------------------------------------------------------ |
| 400  | BlobTooLarge           | Blob exceeds `MAX_BLOB_SIZE` (default 5 MB)            |
| 401  | AuthenticationRequired | Missing or invalid JWT                                 |
| 401  | Unknown group          | `repo` names no registered group (or fails to resolve) |
| 403  | Forbidden              | Caller lacks member role                               |

**Example:**

```bash
curl -X POST "https://group-service.example.com/xrpc/com.atproto.repo.uploadBlob?repo=did:plc:group123" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: image/png" \
  --data-binary @photo.png
```

---

## Member management

### `POST /xrpc/app.certified.group.member.add`

Add a new member to the group.

**Required role:** admin

Callable by an [API key](#authenticating-with-an-api-key) holding `rpc:app.certified.group.member.add`, capped by the issuing member's current role. A key without the scope gets `403 Forbidden`. A key caller puts `repo` on the querystring.

The target group is named by the optional `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "memberDid": "did:plc:newmember",
  "role": "member"
}
```

The `role` field must be `"member"` or `"admin"`. The owner role cannot be assigned via any endpoint — it is fixed at registration and is immutable.

Unless the group's [`membershipVisibility`](#group-settings) is `none`, the service also writes a [membership badge award](#membership-badges) for the new member in the group's repo. That write is best-effort: if the group's PDS fails, `member.add` still succeeds and the award is written later.

**Response (200):**

```json
{
  "memberDid": "did:plc:newmember",
  "role": "member",
  "addedBy": "did:plc:caller",
  "addedAt": "2026-01-15T12:00:00Z"
}
```

**Errors:**

| Code | Name                   | Description                                                         |
| ---- | ---------------------- | ------------------------------------------------------------------- |
| 400  | InvalidRole            | Role is not `member` or `admin`                                     |
| 401  | AuthenticationRequired | Missing or invalid JWT                                              |
| 403  | Forbidden              | Caller lacks admin role, or an API key lacks the `member.add` scope |
| 409  | MemberAlreadyExists    | The DID is already a member                                         |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/app.certified.group.member.add \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "memberDid": "did:plc:newmember",
    "role": "member"
  }'
```

---

### `POST /xrpc/app.certified.group.member.remove`

Remove a member from the group.

**Required role:** admin (or any role for self-removal).

Callable by an [API key](#authenticating-with-an-api-key) holding `rpc:app.certified.group.member.remove`, capped by the issuing member's current role. A key without the scope gets `403 Forbidden`, checked before the membership lookup, so it reveals nothing about the target. A key may remove its own issuer (self-removal) only if it holds the `member.remove` scope. A key caller puts `repo` on the querystring.

The target group is named by the optional `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "memberDid": "did:plc:targetmember",
  "eraseHistory": false
}
```

`eraseHistory` (optional, default `false`) decides what happens to the member's [membership badge awards](#membership-badges):

- `false`: the current award is **ended** — rewritten with `validUntil` set to the removal time. The record stays in the group's repo as history.
- `true`: **every** membership award of this member (the current one and those of earlier membership periods) is **deleted**, so no public record of the membership remains. Requires admin or owner, also when removing yourself: a plain member leaving with `eraseHistory: true` gets `403 Forbidden` and stays a member.

**Former members.** An admin or owner can also erase the history of someone who has already left: `eraseHistory: true` with the DID of a non-member who still has awards deletes those awards and returns `200`. The rule for removing a member applies to the highest role any of those awards records: an admin cannot erase the history of a former admin or owner (`403 Forbidden`, audited); the owner can erase anyone's. Without `eraseHistory`, or when the DID has no awards, the call is still `404 MemberNotFound`. A former member cannot erase their own history through this API (they are no longer a member, so the call is `403 Forbidden`); they have to ask an admin or owner. An API key holding `rpc:app.certified.group.member.remove` can pass `eraseHistory` too: there is no separate scope for it.

The award change is stored in the same transaction as the removal, so it cannot be lost; the record writes to the group's PDS run in the background after the response, as for `member.add`.

**Response (200):**

```json
{}
```

**Errors:**

| Code | Name                   | Description                                                                                                                                                                                                                                                                                                                |
| ---- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | CannotRemoveOwner      | Cannot remove a member with the owner role                                                                                                                                                                                                                                                                                 |
| 401  | AuthenticationRequired | Missing or invalid JWT                                                                                                                                                                                                                                                                                                     |
| 403  | Forbidden              | Caller lacks admin role, target has equal/higher role than caller (and is not removing self), a plain member removing themselves asked for `eraseHistory`, a former member asked to erase their own history, an admin asked to erase the history of a former admin or owner, or an API key lacks the `member.remove` scope |
| 404  | MemberNotFound         | Target is not a group member (and, with `eraseHistory: true`, has no membership awards left to erase)                                                                                                                                                                                                                      |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/app.certified.group.member.remove \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "memberDid": "did:plc:targetmember"
  }'
```

---

### `GET /xrpc/app.certified.group.member.list`

List group members with pagination.

**Required role:** member

The target group is named by the `repo` querystring parameter (`?repo=<handle-or-did>`), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Query parameters:**

| Parameter | Type   | Default | Description                                |
| --------- | ------ | ------- | ------------------------------------------ |
| `repo`    | string | —       | Target group (handle or DID); see above    |
| `limit`   | number | 50      | Results per page (1-100)                   |
| `cursor`  | string | —       | Pagination cursor from a previous response |

**Response (200):**

```json
{
  "members": [
    {
      "did": "did:plc:owner1",
      "role": "owner",
      "addedBy": "did:plc:owner1",
      "addedAt": "2026-01-01T00:00:00Z"
    },
    {
      "did": "did:plc:admin1",
      "role": "admin",
      "addedBy": "did:plc:owner1",
      "addedAt": "2026-01-02T00:00:00Z",
      "membershipAward": {
        "uri": "at://did:plc:group123/app.certified.badge.award/3lbcdefghij22",
        "cid": "bafyrei..."
      }
    }
  ],
  "cursor": "MjAyNi0wMS0wMlQwMDowMDowMFo6OmRpZDpwbGM6YWRtaW4x"
}
```

Members are ordered by `added_at ASC, member_did ASC`. The cursor is a base64-encoded string of `added_at::member_did`.

`membershipAward` is a strong reference (`uri` + `cid`) to the member's current [membership badge award](#membership-badges). It is absent when the member has no published open award: one was never written (the member joined while visibility was `none`, or the group predates membership badges and has not been backfilled), or its write is still pending (award writes run in the background, so a member added a moment ago may not have one yet). Switching to `none` does not hide awards already published: they are still listed.

Identify an award by its `uri`, never its `cid`. A role change rewrites the award in place, which gives it a new CID; a `cid` saved earlier, or one in a response the member wrote earlier, will no longer match.

**Example:**

```bash
curl "https://group-service.example.com/xrpc/app.certified.group.member.list?repo=did:plc:group123&limit=10" \
  -H "Authorization: Bearer $JWT"
```

---

### `POST /xrpc/app.certified.group.role.set`

Change a member's role.

**Required role:** owner

Callable by an [API key](#authenticating-with-an-api-key) holding `rpc:app.certified.group.role.set`, capped by the issuing member's current role, so only an owner-issued key can use it. A key without the scope gets `403 Forbidden`. A key caller puts `repo` on the querystring.

The target group is named by the optional `repo` body field (a handle or DID), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "memberDid": "did:plc:targetmember",
  "role": "admin"
}
```

The `role` field can be `"member"` or `"admin"`. The owner role is immutable through `role.set`: a member cannot be promoted to owner, and an existing owner's role cannot be changed. Ownership transfer is a separate operation — see [Ownership transfer](#ownership-transfer).

The member's open [membership badge award](#membership-badges) is rewritten with the new role in its `note`, which changes its CID (match awards by URI). This happens under every visibility, `none` included, as long as the award was already published. A member who has no award yet (in a group that predates membership badges, say) gets one opened, unless visibility is `none`. The writes run in the background after the response.

**Response (200):**

```json
{
  "memberDid": "did:plc:targetmember",
  "role": "admin"
}
```

**Errors:**

| Code | Name                   | Description                                                                                            |
| ---- | ---------------------- | ------------------------------------------------------------------------------------------------------ |
| 400  | InvalidRole            | Role is not a recognized role (`member`, `admin`, or `owner`)                                          |
| 400  | CannotModifyOwner      | Target already holds the owner role                                                                    |
| 400  | CannotPromoteToOwner   | Cannot promote a member to owner                                                                       |
| 401  | AuthenticationRequired | Missing or invalid JWT                                                                                 |
| 403  | Forbidden              | Caller lacks owner role, attempted to promote above own role, or an API key lacks the `role.set` scope |
| 404  | MemberNotFound         | Target is not a group member                                                                           |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/app.certified.group.role.set \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "did:plc:group123",
    "memberDid": "did:plc:targetmember",
    "role": "admin"
  }'
```

---

## Group settings

Group-level settings. There is one so far, `membershipVisibility`, which controls the [membership badges](#membership-badges).

The value records the group's **intent**. It decides whether new awards are written; it does not change what is written. `public` and `memberChoice` produce identical records, and `settings.get` is member-only, so nobody outside the group can tell those two modes apart.

| Value              | Intent                                                                                          | Records written                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public` (default) | The group intends every membership to be public. Apps may prompt members to accept their award. | An award for every member                                                                                                                                            |
| `memberChoice`     | Each member decides whether to accept their award.                                              | The same as `public`                                                                                                                                                 |
| `none`             | The group publishes no memberships.                                                             | No new awards. Awards already published stay and are kept current: role changes are written, and removing a member ends (or, with `eraseHistory`, deletes) the award |

**Whatever the value, a client shows a membership only once the member has accepted it**: an `app.certified.badge.response` with `response: "accepted"` whose `badgeAward.uri` is the award's URI, in the member's own repo. The award is the group's half of the claim; the response is the member's. Do not treat the modes differently when displaying.

### `GET /xrpc/app.certified.group.settings.get`

Read the group's settings.

**Required role:** member

Callable by an [API key](#authenticating-with-an-api-key) holding `rpc:app.certified.group.settings.get`.

**Query parameters:** `repo` (handle or DID of the target group).

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "membershipVisibility": "public"
}
```

**Errors:**

| Code | Name                   | Description                                                          |
| ---- | ---------------------- | -------------------------------------------------------------------- |
| 400  | InvalidRequest         | `repo` is missing, so no group could be resolved                     |
| 401  | AuthenticationRequired | Missing or invalid JWT, or `repo` names no registered group          |
| 403  | Forbidden              | Caller is not a member, or an API key lacks the `settings.get` scope |

### `POST /xrpc/app.certified.group.settings.set`

Change the group's settings.

**Required role:** admin

Callable by an [API key](#authenticating-with-an-api-key) holding `rpc:app.certified.group.settings.set`, capped by the issuing member's current role. A key caller puts `repo` on the querystring.

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "membershipVisibility": "public"
}
```

`membershipVisibility` is required: `public`, `memberChoice` or `none`.

The value itself is not written into any record. Setting `none` writes nothing: no award is opened for anyone, but awards already published keep being updated, ended and erased as memberships change. Setting `public` or `memberChoice` — including setting the current value again — also **reconciles** the group's awards, which can rewrite existing ones: it opens an award for every current member who lacks one (backdated to when they joined), rewrites awards whose role note drifted, ends awards of DIDs that are no longer members, re-verifies the badge definition (at most once a minute per group) and rewrites every published award if the definition changed, and retries award writes left pending by an earlier PDS failure. It is idempotent; calling it is how a group that predates membership badges is backfilled.

**The call returns once the reconciliation is queued, not written.** The bookkeeping is done before the response; the record writes to the group's PDS run in the background, one write at a time per group, so a large backfill never holds up the response or other membership calls. Repeated calls while a reconciliation is waiting are merged into it. Read the result back with `member.list` (`membershipAward`) or from the group's repo.

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "membershipVisibility": "public",
  "membershipAwards": { "backfilled": 3, "queued": 3 }
}
```

`membershipAwards` is absent when the new value is `none`. `backfilled`: awards opened for members who had none. `queued`: award records waiting to be written to (or deleted from) the group's repo when the call returned, backfilled ones included. A write that then fails stays pending and is retried by the group's next membership change, the next `settings.set`, or once when the service next starts.

**Errors:**

| Code | Name                        | Description                                                           |
| ---- | --------------------------- | --------------------------------------------------------------------- |
| 400  | InvalidMembershipVisibility | `membershipVisibility` is not `public`, `memberChoice` or `none`      |
| 400  | InvalidRequest              | `membershipVisibility` is missing                                     |
| 401  | AuthenticationRequired      | Missing or invalid JWT                                                |
| 403  | Forbidden                   | Caller lacks admin role, or an API key lacks the `settings.set` scope |

---

## Membership badges

The group service publishes the group's membership as [Certified badge](https://github.com/hypercerts-org/hypercerts-lexicon) records in the **group's own repo**, written with the group's stored credentials — the same path as `app.certified.group.repo.createRecord`. They are ordinary public atproto records: read them from the group's PDS with `com.atproto.repo.getRecord` / `listRecords`. The group service does not serve them.

| Record           | Collection                       | Record key                               | Written                                                                                                   |
| ---------------- | -------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Badge definition | `app.certified.badge.definition` | `2222222222222`, the same in every group | At `group.register` / `group.import`; for a group that predates membership badges, before its first award |
| Award            | `app.certified.badge.award`      | A new TID per membership period          | When a member is added, unless visibility is `none`                                                       |

All of these writes run in the background, after the response to the call that caused them.

The definition's key is fixed so its URI follows from the group DID alone: `at://<groupDid>/app.certified.badge.definition/2222222222222`. The lexicon requires a TID key; `2222222222222` is the zero TID.

**Definition:**

```json
{
  "$type": "app.certified.badge.definition",
  "badgeType": "membership",
  "title": "Group member",
  "description": "Member of Example Collective.",
  "allowedIssuers": [{ "$type": "app.certified.defs#did", "did": "did:plc:group123" }],
  "createdAt": "2026-12-01T12:00:00.000Z"
}
```

The description names the group by its handle (the one given at registration or import, else the one in its DID document), else its DID, reduced to plain text of at most 100 characters. It does not use the group's profile display name: any member can write the profile, and the definition is the service's. It is only a description; nothing trusts it.

A record already at the definition key — a re-imported group, say — is reused only if it is the group's own membership definition: `badgeType: "membership"` and `allowedIssuers` exactly `[{ did: <groupDid> }]`, and not written by a member through the repo endpoints (before they refused it). Anything else there is overwritten with the canonical definition. `settings.set` (with `public` or `memberChoice`) reads the definition again; if it has changed, the service rewrites it if needed and rewrites every published award to cite its current CID, so no award keeps pointing at a definition that is no longer there.

**Award:**

```json
{
  "$type": "app.certified.badge.award",
  "badge": {
    "uri": "at://did:plc:group123/app.certified.badge.definition/2222222222222",
    "cid": "bafyrei..."
  },
  "subject": { "$type": "app.certified.defs#did", "did": "did:plc:member1" },
  "note": "admin",
  "validFrom": "2026-12-01T12:00:00.000Z",
  "createdAt": "2026-12-01T12:00:01.000Z"
}
```

- `note` is the member's role as display text, for `admin` and `owner`. Plain members have no note.
- `validFrom` is when the member was added (their `addedAt`).
- `validUntil` is added when the membership ends. Every other field stays as it was.

**Lifecycle:**

| Event                                                    | Award                                                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `member.add`                                             | A new award (new record key)                                                                                                   |
| `role.set`, `ownershipTransfer.accept`, `admin.setOwner` | The same record, `note` rewritten (a new CID). A member who has no award yet gets one opened, unless visibility is `none`      |
| `member.remove`                                          | The same record, `validUntil` set to the removal time; it stays                                                                |
| `member.remove` with `eraseHistory: true`                | Every award of that member deleted, earlier membership periods included; also for a former member, when an admin or owner asks |
| The member is added again                                | A new award for the new period                                                                                                 |
| `settings.set` (`public` / `memberChoice`)               | Awards opened for members who have none; roles refreshed; awards of non-members ended; the definition re-verified              |
| `group.register` / `group.import`                        | The definition, and an award for the owner. On an import, the awards already in the repo are taken over first (below)          |
| `group.destroy`                                          | Every published open award ended (best-effort, bounded)                                                                        |

Whether awards are written at all is the group's [`membershipVisibility`](#group-settings).

**Failures never fail the membership change.** The service keeps, per group, what each award should say, and writes it to the group's PDS in the background after the response. Each PDS call is abandoned after 10 seconds. A flush stops at the first sign that the PDS is unavailable (a timeout, a network error, a 5xx, 429 or 401) and leaves the rest pending; any other rejected write is logged and the flush moves on to the next award. Pending writes are retried by the group's next membership change, by `settings.set`, and once in the background each time the service starts. Each award's record key is assigned before its first write, so a retry overwrites the same record and never creates a duplicate. Every write names the record's expected current CID (`swapRecord`; none for a first write), so a write the service abandoned that the PDS commits later is refused rather than undoing a newer one.

**Re-imported groups.** Before the first award write of a group that came in through `group.import` (an existing account, which may have been registered and destroyed before), the service lists the membership awards already in the group's repo (those whose `badge.uri` is exactly the group's membership definition URI) and takes them over: an open award of a current member becomes that member's award; any other open one — a non-member's, or a second one for the same member — is ended; ended ones are kept as history (and can be erased). An award the service knows a member wrote through the repo endpoints — before they refused membership awards; the service records who wrote each record it relays — is never taken over: it is deleted. (Those records go with the group's data when it is destroyed, which is why destroy deletes such awards first; one destroy could not get to is indistinguishable from the service's own and is taken over.) So are the old awards of someone whose history was erased (`member.remove` with `eraseHistory`) before the listing succeeded. No award is written until that listing has succeeded, so the owner never ends up with two open awards.

The listing is bounded, since an imported group's PDS is one its importer chose: at most 10,000 award records of any kind (endorsements included), 500 requests, 60 seconds, a cursor that never repeats, and 4 MiB per response — a page over that is requested again with half as many records. Until the listing succeeds the group gets no award writes and the awards stay pending; the service logs `could not read existing award records` (a failed request: retried after about 10 seconds, up to five times in a row) or `gave up reading the group's existing award records` (a broken bound, or repeated failures: retried after a minute, doubling up to an hour), and retries by itself. Other groups are unaffected. For a group that really has more award records than that, an operator can mark the takeover done; see [Membership badge takeover](deployment.md#membership-badge-takeover). Groups created with `register`, and groups that existed before membership badges, have nothing to take over and skip this.

**Groups created before membership badges.** The definition and the awards appear member by member: the first `member.add`, `role.set`, `ownershipTransfer.accept` or `admin.setOwner` after the upgrade writes the definition and an award for the member it touched (visibility defaults to `public`). Other current members get theirs only when an admin calls `settings.set` with `public` or `memberChoice`. To opt a group out, set `none` first.

**Reading them.** `member.list` returns each member's current award as `membershipAward` (`uri` + `cid`). Without the group service, list `app.certified.badge.award` in the group's repo and keep only the membership awards. An award is a membership award of the group only if:

- its `badge.uri` is a valid at-uri **exactly equal** to `at://<groupDid>/app.certified.badge.definition/2222222222222` (string comparison, the group's DID — not a handle);
- its `subject` is a DID (`app.certified.defs#did`); and, recommended,
- the definition record at that URI has `badgeType: "membership"` and `allowedIssuers` exactly `[{ did: <groupDid> }]`.

Every other award in the group's repo is **not** a membership award, whatever its definition says: members and apps can still write endorsement awards and their own definitions there (see [Reserved records](#reserved-records)), including definitions with `allowedIssuers` set to the group. Match awards by URI, never by CID: a role change rewrites an award and changes its CID.

**Showing them.** An award alone does not show a membership. In every visibility mode, show it only once the member has accepted it with an `app.certified.badge.response` (`response: "accepted"`) in their own repo. Match the response to the award by `badgeAward.uri` only: the response's `badgeAward.cid` is the CID the award had when the member accepted, and any role change since has given the award a new one.

### Reserved records

Membership badge records are written only by the group service. `app.certified.group.repo.createRecord`, `putRecord` and `deleteRecord` refuse, for every caller — admins, owners and API keys with `repo:` scopes included — with `403 ReservedRecord`:

- any write to, or delete of, `app.certified.badge.definition` at `2222222222222` (`createRecord` with that `rkey` included);
- any `app.certified.badge.definition` with `badgeType: "membership"`, at any key;
- any `app.certified.badge.award` whose `badge.uri` names the group's membership definition: collection `app.certified.badge.definition` and key `2222222222222`, with the group's DID or any handle as authority (handles are not resolved);
- a write to, or delete of, an award key the service manages (`createRecord` with an explicit `rkey` included).

An `app.certified.badge.award` whose `badge.uri` is not a valid at-uri — `AT://…`, no scheme, an empty path segment, a `#fragment` or `?query`, extra segments — is refused with `400 InvalidRequest`: such spellings can parse to the membership definition in some readers.

Each refusal is audit-logged as a denial of the operation, with the collection, record key and reason. An award a member wrote through these endpoints before the refusals existed is deleted by the service itself only when the group is destroyed (best-effort, see [`group.destroy`](#post-xrpcappcertifiedgroupdestroy)). Until then an admin deletes it with `deleteRecord`; [Deployment](deployment.md#membership-awards-planted-in-older-groups) shows how to list the candidates. Other badge records are unaffected: an app can still create, edit and delete endorsement awards and its own definitions in the group's repo. To change a membership award, change the membership (`role.set`, `member.remove`); to delete one, use `member.remove` with `eraseHistory: true`.

---

## Ownership transfer

A group has exactly one owner. Ownership moves through a **two-phase handshake**,
not a unilateral role change: the current owner _proposes_ a new owner, and the
proposed owner must _accept_. Requiring the proposed owner to accept proves they
still control their DID — so a group can never be stranded by handing ownership
to an account whose keys or recovery are lost. A group holds at most one pending
proposal at a time, and a proposal lapses if it is not accepted within **7 days**.

Only the two parties (the current owner and the proposed new owner) can see a
pending transfer; it is deliberately **not** surfaced on `member.list`. All four
methods are JWT-authenticated. `propose`, `cancel` and `status` are additionally
reachable with an [API key](#authenticating-with-an-api-key) carrying the
corresponding `rpc:` scope (subject to the caller's role — `propose` is
owner-only). **`accept` is JWT-only:** an API-key request is refused with
`403 ApiKeyNotPermitted`, because acceptance is what proves the incoming owner
still controls their account and a key carries no such proof. The target group
is named the usual way: `repo` in the body for the procedures, on the
querystring for the `status` query (see
[Targeting a group](#targeting-a-group)).

This member-facing flow is distinct from the operator-only
[`admin.setOwner`](#post-xrpcappcertifiedgroupadminsetowner) break-glass endpoint,
which reassigns ownership unilaterally when the incumbent owner is unavailable.

### `POST /xrpc/app.certified.group.ownershipTransfer.propose`

Propose transferring ownership to another member. Ownership does not move yet.

**Required role:** owner

The proposed new owner must already be a member (bring in a stranger with
`member.add` first). This is a policy choice, not a safety check — the safety
comes from the proposed owner having to accept; requiring membership keeps
outsider onboarding on a single path and lets `propose` fail fast.

A new proposal replaces any existing one — including one naming the same member.
Re-proposing the same `newOwner` therefore acts as a **renewal**: it issues fresh
`createdAt` / `expiresAt` values and restarts the 7-day expiry window, so an owner
can keep a proposal alive while waiting for the recipient to accept.

**Request body:**

```json
{
  "repo": "did:plc:group123",
  "newOwner": "did:plc:newowner"
}
```

`newOwner` is a handle or DID.

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "proposedOwner": "did:plc:newowner",
  "proposedBy": "did:plc:currentowner",
  "createdAt": "2026-07-24T12:00:00.000Z",
  "expiresAt": "2026-07-31T12:00:00.000Z"
}
```

**Errors:**

| Code | Name           | Description                                             |
| ---- | -------------- | ------------------------------------------------------- |
| 400  | InvalidRequest | `newOwner` is a malformed DID or an unresolvable handle |
| 400  | NotAMember     | The proposed new owner is not a member of the group     |
| 400  | AlreadyOwner   | The proposed new owner is already the owner             |
| 403  | Forbidden      | Caller is not the owner                                 |
| 404  | UnknownGroup   | `repo` does not resolve to a managed group              |

### `POST /xrpc/app.certified.group.ownershipTransfer.accept`

Accept a pending transfer and become the group's owner. **Callable only by the
proposed new owner.** The previous owner is demoted to admin and the caller
promoted to owner atomically; the pending proposal is cleared.

**Required role:** the caller must be the proposed new owner (any member role).

**API keys cannot call this method.** `accept` must be made with a
DID-authenticated JWT; an API-key request is refused with `ApiKeyNotPermitted`.
Acceptance is what proves the incoming owner still controls their DID, and a key
is a bearer secret with no cryptographic tie to that DID's signing key — it keeps
working after its creator can no longer sign (lost PDS credentials, a suspended
or shut-down PDS, an unrecoverable self-hosted key, or a DID document rotated
away by someone else). Allowing a key here would let ownership land on an account
nobody controls, recoverable only via the operator-only
`app.certified.group.admin.setOwner`. `propose`, `cancel` and `status` remain
key-accessible.

**Request body:**

```json
{
  "repo": "did:plc:group123"
}
```

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "owner": "did:plc:newowner",
  "previousOwner": "did:plc:currentowner",
  "updatedAt": "2026-07-24T12:05:00.000Z"
}
```

**Errors:**

| Code | Name               | Description                                                                               |
| ---- | ------------------ | ----------------------------------------------------------------------------------------- |
| 403  | ApiKeyNotPermitted | Request authenticated with an API key; `accept` requires a DID-authenticated JWT          |
| 403  | Forbidden          | Caller is not a member of the group (membership is checked before the recipient identity) |
| 404  | NoPendingTransfer  | No live pending transfer, **or** the caller is a member but not the proposed new owner    |
| 404  | UnknownGroup       | `repo` does not resolve to a managed group                                                |

The two `NoPendingTransfer` cases are deliberately indistinguishable. Returning a
distinct error to a non-recipient would tell any member that a transfer is in
flight, which only the two parties may know — the refusal must not become the
disclosure. Operators can still tell the cases apart from the audit log, which
records the true reason.

### `POST /xrpc/app.certified.group.ownershipTransfer.cancel`

Abandon a pending transfer without moving ownership. Callable by the current
owner (revoking their proposal) or the proposed new owner (declining).

**Request body:**

```json
{
  "repo": "did:plc:group123"
}
```

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "cancelled": true
}
```

**Errors:**

| Code | Name              | Description                                                                |
| ---- | ----------------- | -------------------------------------------------------------------------- |
| 404  | NoPendingTransfer | No live pending transfer to cancel, **or** the caller is not a party to it |
| 404  | UnknownGroup      | `repo` does not resolve to a managed group                                 |

As with `accept`, the two `NoPendingTransfer` cases are indistinguishable on
purpose, so a non-party cannot use the response to detect a transfer.

### `GET /xrpc/app.certified.group.ownershipTransfer.status`

Report the group's pending transfer, if any. Details are disclosed only to the
current owner and the proposed new owner. Returns `pending: false` when there is
no live proposal — and also to any member who is not a party, so that the
response reveals nothing about whether a transfer exists.

**Query parameters:** `repo` (handle or DID of the target group).

**Response (200) — a pending transfer visible to a party:**

```json
{
  "groupDid": "did:plc:group123",
  "pending": true,
  "proposedOwner": "did:plc:newowner",
  "proposedBy": "did:plc:currentowner",
  "createdAt": "2026-07-24T12:00:00.000Z",
  "expiresAt": "2026-07-31T12:00:00.000Z"
}
```

**Response (200) — nothing pending:**

```json
{
  "groupDid": "did:plc:group123",
  "pending": false
}
```

**Errors:**

| Code | Name             | Description                                                                       |
| ---- | ---------------- | --------------------------------------------------------------------------------- |
| 400  | `InvalidRequest` | `repo` is missing, so no group could be resolved                                  |
| 401  | —                | `repo` does not resolve to a managed group (rejected at auth, like `member.list`) |

A non-party member is **not** refused: they receive the same
`{ "pending": false }` response as when no transfer exists. Refusing them would
itself disclose that a transfer is in flight, so the two cases are made
identical; the audit log records the real outcome.

---

## API key management

JWT-authenticated methods for issuing and revoking [API keys](#authenticating-with-an-api-key). Any group member can create, list, and revoke their own keys; owners can list and revoke all keys in the group. A member can only create keys with scopes their current role can use; for example, `audit.query` requires admin. The wildcard `rpc:*` is the exception: it names no operation, so it is accepted for any role and grants whatever that member's role permits **at request time** — a member's `rpc:*` key can call `member.list` but is still refused `audit.query` with a `403`. `rpc:*` also covers `member.add`, `member.remove`, `role.set`, `settings.get` and `settings.set`: any member's `rpc:*` key can call `settings.get`, an admin's can call `member.add`, `member.remove` and `settings.set`, and an owner's can call all of them. A key that can call `member.remove` can also pass `eraseHistory`; there is no separate scope for it. Any member's `rpc:*` key can also remove its own issuer (self-removal), since the role check is skipped for that case; an owner's key still cannot, because owner removal is refused. Because the cap follows the issuer's current role, promoting or demoting them widens or narrows an existing wildcard key with no re-issue. A key can never manage keys, and can never call ownership-transfer `accept`. These methods target a group the same way as other group-scoped methods (`repo` in the body for the procedures, on the querystring for the `list` query).

### `POST /xrpc/app.certified.group.keys.create`

Mint a key for the authenticated group member.

Request body:

```json
{
  "repo": "did:plc:group123",
  "name": "platform backend",
  "scopes": ["rpc:app.certified.group.member.list"]
}
```

**Scope kinds:**

| kind    | form                                              | grants                                                                                                                                                                     |
| ------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rpc:`  | `rpc:<method>` (friendly)                         | a service method (`member.list`, `audit.query`, `member.add`, `member.remove`, `role.set`, `settings.get`, `settings.set`, ownership-transfer `propose`/`cancel`/`status`) |
| `repo:` | `repo:<collection>?action=create\|update\|delete` | a PDS-repo write (createRecord / putRecord / deleteRecord) on that collection                                                                                              |
| `blob:` | `blob:<accept>` (e.g. `blob:image/*`, `blob:*/*`) | `uploadBlob` of a matching content type                                                                                                                                    |

For `rpc:` scopes, pass the friendly `rpc:<method>` name — a key only ever calls the CGS it was minted on, so the service binds each scope to its own audience (`?aud=did:web:<host>%23certified_group_service`) before storing; you do **not** supply an `aud`, and the response echoes the stored **canonical** form. `repo:` and `blob:` scopes carry no `aud` and are stored as given. For a `repo:` write, the scope picks the collection + action; the caller's **role** still decides whose records may be touched (a member-issued key can only mutate records that member authored — `repo:` scopes have no own-vs-any axis).

Response — the plaintext `key` is returned **only here**:

```json
{
  "keyRef": "ab12cd34",
  "key": "cgsk_ab12cd34.Zlen…",
  "scopes": [
    "rpc:app.certified.group.member.list?aud=did:web:group-service.example.com%23certified_group_service"
  ],
  "createdAt": "2026-06-06T12:00:00.000Z"
}
```

Errors: `Forbidden` (not a group member, using API-key auth, or requesting a scope above the caller's role), `InvalidScope` (a scope that is unparseable, names a non-RPC method, or carries an `aud` for a different service).

### `GET /xrpc/app.certified.group.keys.list`

List keys. Members see only keys they created; owners see all keys in the group. Never returns the secret or its hash. Params: `repo`, `limit`, `cursor`, `includeRevoked` (default `false`).

```json
{
  "keys": [
    {
      "keyRef": "ab12cd34",
      "name": "platform backend",
      "scopes": [
        "rpc:app.certified.group.member.list?aud=did:web:group-service.example.com%23certified_group_service"
      ],
      "createdBy": "did:plc:owner",
      "createdAt": "2026-06-06T12:00:00.000Z",
      "lastUsedAt": "2026-06-06T12:05:00.000Z"
    }
  ]
}
```

### `POST /xrpc/app.certified.group.keys.delete`

Revoke a key (soft-delete; rejected on next use). Members can revoke their own keys; owners can revoke any key in the group. Idempotent.

Request body: `{ "repo": "did:plc:group123", "keyRef": "ab12cd34" }`. Response: `{ "keyRef": "ab12cd34", "revokedAt": "2026-06-06T13:00:00.000Z" }`. Errors: `Forbidden`, `KeyNotFound`.

---

## Cross-group queries

These endpoints operate at the service level rather than on a single group. The JWT `aud` must be the **service DID** (not a group DID), and `lxm` must match the endpoint's NSID.

**Discovering the service DID:** The service DID is published at the `/.well-known/did.json` endpoint. Resolve it once and cache it for the lifetime of your session.

**Minting a service-level JWT:** Build the JWT exactly as you would for a group-level call, but set `aud` to the service DID instead of a group DID. The `iss`, `lxm`, `jti`, and `exp` fields work the same way. Sign the token with your DID's signing key as usual.

### `GET /xrpc/app.certified.groups.membership.list`

List all groups the authenticated user belongs to on this group service.

**Authentication:** service-level (JWT `aud` = service DID)

**Required role:** none (any authenticated user can list their own memberships)

**Query parameters:**

| Parameter | Type   | Default | Description                                |
| --------- | ------ | ------- | ------------------------------------------ |
| `limit`   | number | 50      | Results per page (1-100)                   |
| `cursor`  | string | —       | Pagination cursor from a previous response |

**Response (200):**

```json
{
  "groups": [
    {
      "groupDid": "did:plc:group123",
      "role": "admin",
      "joinedAt": "2026-01-15T12:00:00.000Z"
    },
    {
      "groupDid": "did:plc:group456",
      "role": "member",
      "joinedAt": "2026-02-01T09:30:00.000Z"
    }
  ],
  "cursor": "MjAyNi0wMi0wMVQwOTozMDowMFo6OmRpZDpwbGM6Z3JvdXA0NTY="
}
```

Groups are ordered by `joinedAt ASC, groupDid ASC`. Paginate by passing the returned `cursor` value into the next request until `cursor` is absent from the response, which indicates the final page.

> **Treat the cursor as opaque.** Its internal format may change between service versions. Do not construct, parse, or modify cursor values — always use them exactly as returned.

**Errors:**

| Code | Name                   | Description                 |
| ---- | ---------------------- | --------------------------- |
| 400  | InvalidCursor          | Malformed pagination cursor |
| 401  | AuthenticationRequired | Missing or invalid JWT      |

**Error response format:**

```json
{
  "error": "InvalidCursor",
  "message": "Invalid cursor"
}
```

```json
{
  "error": "AuthenticationRequired",
  "message": "Authentication Required"
}
```

> **Important — single-instance scope:** This endpoint only lists groups managed by **this** group service instance. If the caller is a member of groups on other group service instances, those memberships will not appear here. There is currently no cross-service federation or discovery mechanism for memberships.

**Example:**

```bash
curl "https://group-service.example.com/xrpc/app.certified.groups.membership.list?limit=10" \
  -H "Authorization: Bearer $JWT"
```

---

## Audit log

### `GET /xrpc/app.certified.group.audit.query`

Query the group's audit log.

**Required role:** admin

The target group is named by the `repo` querystring parameter (`?repo=<handle-or-did>`), with JWT `aud` = service DID. The legacy `aud` = group DID form (no `repo`) still works but is deprecated; see [Targeting a group](#targeting-a-group).

**Query parameters:**

| Parameter    | Type   | Default | Description                                          |
| ------------ | ------ | ------- | ---------------------------------------------------- |
| `repo`       | string | —       | Target group (handle or DID); see above              |
| `limit`      | number | 50      | Results per page (1-100)                             |
| `cursor`     | string | —       | Pagination cursor from a previous response           |
| `actorDid`   | string | —       | Filter by actor DID                                  |
| `action`     | string | —       | Filter by action (e.g. `createRecord`, `member.add`) |
| `collection` | string | —       | Filter by collection NSID                            |

**Response (200):**

```json
{
  "entries": [
    {
      "id": 42,
      "actorDid": "did:plc:member1",
      "action": "createRecord",
      "collection": "app.bsky.feed.post",
      "rkey": "3abc123",
      "result": "permitted",
      "detail": {
        "collection": "app.bsky.feed.post",
        "rkey": "3abc123"
      },
      "createdAt": "2026-01-15T12:00:00Z"
    }
  ],
  "cursor": "NDI="
}
```

Entries are ordered newest first (`id DESC`). The `detail` field is a JSON object parsed from the stored JSON string.

#### Action values

Every audited operation produces one of the following `action` strings. Denied operations use the same action value with `"result": "denied"` and an additional `reason` field in `detail`.

| Action                      | Trigger                                                                 | `detail` fields                                          |
| --------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `group.register`            | Group created via `app.certified.group.register`                        | `{ handle }`                                             |
| `group.import`              | Existing account imported via `app.certified.group.import`              | `{ handle }`                                             |
| `member.add`                | Member added via `member.add`                                           | `{ memberDid, role }`                                    |
| `member.remove`             | Member removed via `member.remove`, or a former member's history erased | `{ memberDid, eraseHistory?, formerMember? }`            |
| `role.set`                  | Role changed via `role.set`                                             | `{ memberDid, previousRole, newRole }`                   |
| `settings.set`              | Group settings changed via `settings.set`                               | `{ membershipVisibility, previousMembershipVisibility }` |
| `settings.get`              | Denied settings read (permitted reads are not logged)                   | `{ reason }`                                             |
| `admin.setOwner`            | Owner reassigned via the admin `setOwner` endpoint                      | `{ newOwner, previousOwner, addedAsMember, noop? }`      |
| `ownershipTransfer.propose` | Ownership transfer proposed via `ownershipTransfer.propose`             | `{ proposedOwner, expiresAt }`                           |
| `ownershipTransfer.accept`  | Transfer accepted; ownership moved via `ownershipTransfer.accept`       | `{ newOwner, previousOwner }`                            |
| `ownershipTransfer.cancel`  | Pending transfer cancelled via `ownershipTransfer.cancel`               | `{ proposedOwner, proposedBy }`                          |
| `ownershipTransfer.status`  | Non-party status probe denied                                           | `{ reason }`                                             |
| `keys.create`               | API key created                                                         | `{ createdKeyRef, name, scopes }`                        |
| `keys.delete`               | API key revoked                                                         | `{ revokedKeyRef }`                                      |
| `keys.list`                 | Unauthorized key-list attempt                                           | `{ reason }`                                             |
| `createRecord`              | Record created (via `createRecord` or `putRecord` for a new rkey)       | `{ collection, rkey }`                                   |
| `putOwnRecord`              | Caller updated a record they authored                                   | `{ collection, rkey }`                                   |
| `putAnyRecord`              | Updated another member's record or wrote at an untracked key            | `{ collection, rkey }`                                   |
| `putRecord:profile`         | Group profile updated (`app.bsky.actor.profile` rkey `self`)            | `{ collection, rkey }`                                   |
| `deleteOwnRecord`           | Caller deleted a record they authored                                   | `{ collection, rkey }`                                   |
| `deleteAnyRecord`           | Caller deleted another member's record                                  | `{ collection, rkey }`                                   |
| `uploadBlob`                | Blob uploaded via `uploadBlob`                                          | _(none)_                                                 |

**Denied entries** include the same `detail` fields as permitted entries, plus a `reason` string explaining why the operation was denied:

```json
{
  "action": "deleteAnyRecord",
  "result": "denied",
  "detail": {
    "collection": "app.bsky.feed.post",
    "rkey": "3abc123",
    "reason": "Forbidden: role 'member' cannot perform 'deleteAnyRecord'"
  }
}
```

**Example:**

```bash
# All audit entries
curl "https://group-service.example.com/xrpc/app.certified.group.audit.query?repo=did:plc:group123" \
  -H "Authorization: Bearer $JWT"

# Filter by actor
curl "https://group-service.example.com/xrpc/app.certified.group.audit.query?repo=did:plc:group123&actorDid=did:plc:member1" \
  -H "Authorization: Bearer $JWT"

# Filter by action
curl "https://group-service.example.com/xrpc/app.certified.group.audit.query?repo=did:plc:group123&action=member.add" \
  -H "Authorization: Bearer $JWT"
```

---

## Admin operations

These are **operator-only** endpoints, under the `app.certified.group.admin.*`
namespace. They are not part of the member-facing API and are not reachable
with a service-auth JWT or an API key.

### Authentication and trust model

Admin endpoints use **HTTP Basic auth** — username `admin`, password the
service's configured `CGS_ADMIN_PASSWORD` — rather than group membership or a
signed JWT. This is the same mechanism the upstream AT Protocol **reference PDS
implementation** uses for its `com.atproto.admin.*` endpoints, deliberately
adopted here.

The trust model follows directly from that precedent. A PDS operator can
already read and modify much of the data and accounts they host; the
expectation is simply that they exercise that power only in ways their users
have agreed to and that benefit those users. The group service hosts groups on
behalf of its users in exactly the same way, so it adopts the same trust model:
the CGS operator holds an administrative credential that can act on hosted
groups, and is expected to use it only with the consent of, and for the benefit
of, the groups it hosts. Crucially, this power is **accountable**: every admin
action is recorded in the target group's audit log, attributed to actor `admin`,
so its use is transparent and reviewable by the group. An ownership change via
`setOwner`, for example, is logged as an `admin.setOwner` entry capturing the
new owner, the previous owner, and whether the new owner was added as a member —
see [`setOwner`](#post-xrpcappcertifiedgroupadminsetowner) and the
[audit-log action values](#action-values).

If `CGS_ADMIN_PASSWORD` is not configured, **all** admin endpoints are disabled and
every request to them is rejected with `401`. There is no insecure default. The
password must be at least 16 non-whitespace characters.

### `POST /xrpc/app.certified.group.admin.setOwner`

Reassign a group's owner. The previous owner (if any) is demoted to `admin`.
The new owner is promoted in place if they are already a member, or **added as a
new owner member if they are not** — this supports operator recovery when the
incumbent owner is unavailable (e.g. lost keys, incapacitated, left the
organisation), which is the primary reason this endpoint exists. The owner role
is otherwise immutable: `role.set` cannot create or change an owner, so this is
the only way to change it.

**Authentication:** HTTP Basic (`admin` / `CGS_ADMIN_PASSWORD`).

**Request body:**

| Field      | Type   | Description                   |
| ---------- | ------ | ----------------------------- |
| `repo`     | string | Target group (handle or DID)  |
| `newOwner` | string | The new owner (handle or DID) |

**Response (200):**

```json
{
  "groupDid": "did:plc:group123",
  "owner": "did:plc:newowner",
  "previousOwner": "did:plc:oldowner",
  "addedAsMember": false,
  "noop": false,
  "updatedAt": "2026-06-25T12:00:00.000Z"
}
```

- `previousOwner` is omitted if the group had no owner.
- `addedAsMember` is `true` when `newOwner` was not previously a member and was
  added as a new owner member.
- `noop` is `true` (and nothing changes) when `newOwner` is already the owner.

**Errors:**

| Code | Name                   | Description                                                                              |
| ---- | ---------------------- | ---------------------------------------------------------------------------------------- |
| 400  | InvalidRequest         | `newOwner` is malformed or cannot be resolved to a DID                                   |
| 401  | AuthenticationRequired | Missing/invalid Basic credentials, or admin endpoints disabled (no `CGS_ADMIN_PASSWORD`) |
| 404  | UnknownGroup           | `repo` does not resolve to a managed group                                               |

**Example:**

```bash
curl -X POST https://group-service.example.com/xrpc/app.certified.group.admin.setOwner \
  -u "admin:$CGS_ADMIN_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{"repo":"did:plc:group123","newOwner":"did:plc:newowner"}'
```

> Because the change is applied in-process (through the same database connection
> the read paths use), it takes effect immediately — no service restart is
> needed.
