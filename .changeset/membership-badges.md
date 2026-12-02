---
'group-service': minor
---

Groups now publish each member's membership as a public "Group member" badge, marked as ended when they leave; admins can choose whether badges are published.

**Affects:** End users, Client app developers, Operators

**End users:**

- Joining a group now publishes a public record in the group's account saying you are a member, with your role if you are an admin or the owner and the date you joined. Anyone can read it, as with all records in the group's account. Apps should only show it once you have accepted it from your own account.
- When you leave or are removed, the record is kept but marked as ended on that date. An admin or owner removing you can instead delete every membership record you ever had in that group, and can also do this after you have left. If you are a plain member, you cannot delete the records yourself when leaving, and nobody can delete their own records once they have left; ask an admin or owner.
- A group's admins choose what the group intends: `public` (the default: every membership is meant to be public), `memberChoice` (each member decides whether to accept theirs), or `none` (no new records). `public` and `memberChoice` write the same records.
- When a group is removed from the service, its open membership records are marked as ended.

**Client app developers:**

- The group service writes `app.certified.badge.definition` and `app.certified.badge.award` records (hypercerts lexicon) into the group's repo with the group's credentials. The definition is at `at://<groupDid>/app.certified.badge.definition/2222222222222` in every group; awards have one TID record key per membership period. Read them from the group's PDS like any other record.
- **Show a membership only once the member has accepted it**, with an `app.certified.badge.response` (`response: "accepted"`) in their own repo — in every visibility mode. The mode records the group's intent and does not change what is written; outsiders cannot tell `public` from `memberChoice`, so do not treat them differently.
- **Match awards by URI, never CID.** A role change rewrites the award in place and changes its CID, so the `cid` in `member.list` or in a member's `badge.response` can be out of date.
- `app.certified.group.repo.createRecord`, `putRecord` and `deleteRecord` now refuse membership badge records with `403 ReservedRecord`, for every caller including admins and API keys: any write to or delete of the definition key `2222222222222`, any definition with `badgeType: "membership"`, any award whose `badge.uri` is the group's membership definition, and a put or delete of an award the service manages. The refusal is audit-logged. Other badge records, such as endorsement awards and an app's own definitions, work as before.
- New `app.certified.group.settings.get` (query, any member) and `app.certified.group.settings.set` (procedure, admin) read and change `membershipVisibility`: `public`, `memberChoice` or `none`. An unknown value returns `400 InvalidMembershipVisibility`; a missing one `400 InvalidRequest`.
- `settings.set` with `public` or `memberChoice` also backfills awards for current members who have none, re-verifies the badge definition and retries failed writes. It returns once that work is queued, with `membershipAwards: { backfilled, queued }`; the records are written in the background afterwards.
- `app.certified.group.member.remove` takes an optional `eraseHistory` boolean (default `false`). `false` ends the member's award by setting `validUntil`; `true` deletes all of their awards and needs the admin or owner role, also when removing yourself (`403 Forbidden` otherwise). An admin or owner can pass `eraseHistory: true` for a former member who still has awards: they are deleted and the call returns `200` (without awards it is still `404 MemberNotFound`).
- `app.certified.group.member.list` items carry `membershipAward` (`uri`, `cid`) once the member's award has been published.
- Badge writes run in the background after the response and never fail `member.add`, `member.remove`, `role.set`, `ownershipTransfer.accept`, `admin.setOwner`, `register`, `import` or `destroy`. `membershipAward` can lag a moment behind `member.add`. A failed write is logged and retried on the group's next membership change, `settings.set`, or service restart.
- **API keys:** existing `rpc:*` keys now also reach `settings.get` and `settings.set`, capped by the issuing member's role (any member's key can read; an admin's or owner's can change). Keys holding `rpc:app.certified.group.member.remove` can now pass `eraseHistory`; there is no separate scope for it.
- New audit action `settings.set` with detail `{ membershipVisibility, previousMembershipVisibility }`; `member.remove` detail gains `eraseHistory: true` when it was set, and `formerMember: true` when it erased a former member's awards.
- Re-importing an account after `destroy` takes over the membership awards already in its repo instead of opening a second award for the owner.

See `docs/api-reference.md` (Group settings, Membership badges, Reserved records) for shapes.

**Operators:**

- Per-group migration `006_membership_badges` adds the `group_settings` and `membership_awards` tables. It runs for every registered group when the service starts, and for a new group at `register` / `import`.
- **Existing groups start publishing on their own.** With no `group_settings` row a group's visibility is `public`, so in a group that existed before this release the next `member.add`, `role.set`, `ownershipTransfer.accept` or `admin.setOwner` writes the badge definition and an award for the member it touched. Other current members get awards only when an admin calls `app.certified.group.settings.set` with `public` or `memberChoice`. To keep a group out, set `none` first.
- Every membership change now makes record writes to the group's PDS, in the background. At startup the service retries, one group at a time, any badge writes still pending from before the restart (it opens no new awards). Failures appear in the logs as `membership badge: ...` warnings. `group.destroy` now waits up to about 30 seconds for the group's PDS to end its open awards.
