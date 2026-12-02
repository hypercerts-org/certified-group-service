# Members, roles, and the audit log

> Read this file when adding/removing members, setting roles, or reading the
> audit log. It carries the role model and the constraints you'll hit; endpoint
> shapes are in `docs/integration-guide.md` and `docs/api-reference.md`.

## Roles are per-group (a user can be owner of one, member of another)

Every check is scoped to the group named by `repo`.

| Role   | May do (within that group)                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| member | create records, edit/delete **own** records, upload blobs, list members, read group settings                                      |
| admin  | + edit/delete **any** member's records, edit group profile, add/remove members, audit, change group settings, erase badge history |
| owner  | + set member/admin roles, propose ownership transfer                                                                              |

## Constraints (server-enforced — don't fight them)

- **Owner never changes via `role.set`.** Set at register/import; `role.set`
  refuses to promote anyone to owner or modify an existing owner, and
  `member.remove` refuses to remove an owner. Ownership moves only through the
  dedicated `ownershipTransfer.*` handshake (below) or the operator-only
  `admin.setOwner` break-glass endpoint.
- `member.add` / `role.set` assign only `member` or `admin`. Admins can't add at
  or above their own level.
- Any **non-owner** member can **self-remove**; removing others needs admin.
  An API key can call `member.add`, `member.remove` and `role.set` only with the
  matching `rpc:` scope, capped by its issuer's role (`rpc:*` covers all three,
  and `settings.get` / `settings.set` too). A key with the `member.remove` scope
  can pass `eraseHistory`; there is no separate scope for it.
  A key without the scope gets `403 Forbidden`; key callers put `repo` on the
  querystring. A key may self-remove its issuer only with the `member.remove` scope.
  The owner cannot self-remove — `member.remove` rejects removing an owner
  (`CannotRemoveOwner`); transfer ownership away first.
- **Authorship is immutable** — preserved across `putRecord`. A member edits/deletes
  only records they authored; touching another author's record needs admin
  (`putAnyRecord` / `deleteAnyRecord` in the RBAC layer).
- **Editing the group profile** (`app.bsky.actor.profile`, rkey `self`) always
  requires **admin**, regardless of who created it.

Endpoint signatures:
[integration-guide.md#managing-members-and-roles](https://github.com/hypercerts-org/certified-group-service/blob/main/docs/integration-guide.md#managing-members-and-roles).

## Ownership transfer (two-phase)

Ownership moves through `app.certified.group.ownershipTransfer.*`, not a role
change. The owner `propose`s an existing member; ownership moves only when that
member `accept`s (their authenticated accept proves they still control their DID
— so a group can't be stranded on a lost account). Either party can `cancel`,
and an un-accepted proposal expires after **7 days**. A group holds at most one
pending proposal.

- `propose` — **owner-only**; target must already be a member (add strangers
  with `member.add` first). Re-proposing the same member **renews** the
  proposal, restarting the 7-day window.
- `accept` — callable **only by the proposed member**; demotes the old owner to
  admin and promotes the caller atomically. **JWT-only**: an API-key request is
  refused with `403 ApiKeyNotPermitted`, and no `rpc:` scope exists to grant it.
  A key outlives its creator's ability to authenticate as their DID, so allowing
  it here would defeat the liveness proof the accept step exists for. Automate
  the rest with a key if you like, but route this step through the user's own
  authenticated session.
- `cancel` — either party (owner revoking, or proposed member declining).
- `status` — a **query**; disclosed **only to the two parties**, deliberately
  not surfaced on `member.list`. A non-party gets the same `pending: false` as
  when no transfer exists — refusing them would itself reveal that one is in
  flight. Same reasoning on `accept`/`cancel`: a non-party gets `404
NoPendingTransfer`, indistinguishable from nothing pending.

`accept`/`cancel`/`status` carry a `member` role floor, but the real gate is an
in-handler identity check — role alone doesn't let a bystander act. Endpoint
shapes and error tables:
[api-reference.md#ownership-transfer](https://github.com/hypercerts-org/certified-group-service/blob/main/docs/api-reference.md#ownership-transfer).

## Membership badges (written for you)

The service publishes membership as `app.certified.badge.award` records in the
**group's** repo (definition at the fixed key
`at://<groupDid>/app.certified.badge.definition/2222222222222`, one award per
membership period). You can't create, edit or delete them yourself:
`repo.createRecord` / `putRecord` / `deleteRecord` answer `403 ReservedRecord`
to any membership definition, any award citing the group's membership
definition, and any award the service manages — for admins and API keys too —
and `400 InvalidRequest` to an award whose `badge.uri` is not a valid at-uri.
Endorsement awards and your own definitions are unaffected. `member.add`,
`member.remove`, `role.set`, ownership changes and `group.destroy` (which ends
the published awards, best-effort) maintain them.

- **Which awards are memberships:** only those whose `badge.uri` is exactly
  `at://<groupDid>/app.certified.badge.definition/2222222222222` (string
  compare, the group's DID) with a DID subject; ideally also check that
  definition has `badgeType: "membership"` and `allowedIssuers` exactly the
  group. Every other award in the group's repo is not a membership, even if its
  definition names the group as issuer.

- `member.remove` **ends** the award (`validUntil`) by default; pass
  `eraseHistory: true` to delete all of that member's awards. Erasing needs
  admin/owner, **even for self-removal** — a plain member gets `403`. An
  admin/owner can also erase a **former** member's awards (`eraseHistory: true`
  on a non-member who still has awards → `200`; no awards → `404
MemberNotFound`), but an admin can't erase a former admin's or owner's
  (`403`; the owner can). A former member can't erase their own.
- `member.list` items carry `membershipAward: { uri, cid }` once published.
  **Match by `uri`, never `cid`** — a role change rewrites the award and
  changes its CID.
- **Show a membership only once the member has accepted it** — an
  `app.certified.badge.response` (`response: "accepted"`, matched by
  `badgeAward.uri`) in their own repo — **in every mode**.
- `settings.get` (member) / `settings.set` (admin) control
  `membershipVisibility`, the group's intent: `public` (default; apps may prompt
  members to accept), `memberChoice` (members decide; the same records as
  `public`), `none` (no new awards; published ones are kept current). Don't
  treat `public` and `memberChoice` differently — outsiders can't tell them
  apart.
- Badge writes run **after** the response and never fail the membership call;
  `membershipAward` may lag a moment. In a group created before this feature, a
  member gets an award when a membership call touches them; `settings.set` with
  `public` or `memberChoice` backfills everyone (idempotent; it returns
  `{ backfilled, queued }` and writes in the background).

Shapes and lifecycle:
[api-reference.md#membership-badges](https://github.com/hypercerts-org/certified-group-service/blob/main/docs/api-reference.md#membership-badges).

## Audit log

`audit.query` is a **query** (`repo` on querystring) and **admin-only**. Every
action — permitted **and denied** — is logged, so it's where "why was this
refused" is answered. Filter by `actorDid`, `action`, `collection`. Action values
and `detail` shapes:
[api-reference.md#audit-log](https://github.com/hypercerts-org/certified-group-service/blob/main/docs/api-reference.md#audit-log).
