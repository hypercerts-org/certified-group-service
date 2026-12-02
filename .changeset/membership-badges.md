---
'group-service': minor
---

Groups now publish each member's membership as a public "Group member" badge, marked as ended when they leave; admins can choose whether badges are published.

**Affects:** End users, Client app developers, Operators

**End users:**

- Joining a group now publishes a public record in the group's account saying you are a member, with your role if you are an admin or the owner and the date you joined. Anyone can read it, as with all records in the group's account. Apps should only show it once you have accepted it from your own account.
- When you leave or are removed, the record is kept but marked as ended on that date. An admin or owner removing you can instead delete every membership record you ever had in that group, and can also do this after you have left, except that only the owner can delete the records of a former admin. If you are a plain member, you cannot delete the records yourself when leaving, and nobody can delete their own records once they have left; ask an admin or owner. The owner's own record can be ended but never deleted.
- A group's admins choose what the group intends: `public` (the default: every membership is meant to be public), `memberChoice` (each member decides whether to accept theirs), or `none` (no new records). `public` and `memberChoice` write the same records.
- When a group is removed from the service, the service tries to mark its published membership records as ended. This is best-effort: if the group's server does not answer in time, some records stay open.

**Client app developers:**

- The service writes `app.certified.badge.definition` (at `at://<groupDid>/app.certified.badge.definition/2222222222222` in every group) and one `app.certified.badge.award` per membership period into the group's repo, in the background after the membership call returns. `member.list` items carry `membershipAward` (`uri`, `cid`) once it is published.
- **An award is a membership award only if its `badge.uri` is exactly that definition URI** (string comparison, with the group's DID) and its subject is a DID; checking that the definition has `badgeType: "membership"` and `allowedIssuers` exactly the group is recommended. Other awards in the group's repo, including ones citing definitions that name the group as issuer, are not memberships. Show a membership only once the member has accepted it with an `app.certified.badge.response`, in every visibility mode, and match awards by URI, never CID: a role change changes the CID.
- New `app.certified.group.settings.get` / `settings.set` read and change `membershipVisibility`. `member.remove` takes `eraseHistory`, also for a former member (an admin cannot erase a former admin's or owner's history). `repo.createRecord`, `putRecord` and `deleteRecord` refuse membership badge records with `403 ReservedRecord` for every caller, and an award whose `badge.uri` is not a valid at-uri with `400 InvalidRequest`; endorsement awards and an app's own definitions work as before.
- Existing `rpc:*` API keys also reach `settings.get` / `settings.set`, capped by the issuing member's role. New audit action `settings.set`; `member.remove` detail gains `eraseHistory` and `formerMember`.

Contract, lifecycle and error tables: `docs/api-reference.md` (Group settings, Membership badges, Reserved records).

**Operators:**

- Per-group migration `006_membership_badges` adds the `group_settings` and `membership_awards` tables. It runs for every registered group when the service starts, and for a new group at `register` / `import`.
- **Existing groups start publishing on their own.** With no `group_settings` row a group's visibility is `public`, so in a group that existed before this release the next `member.add`, `role.set`, `ownershipTransfer.accept` or `admin.setOwner` writes the badge definition and an award for the member it touched. Other current members get awards only when an admin calls `app.certified.group.settings.set` with `public` or `memberChoice`. To keep a group out, set `none` first.
- Every membership change now makes record writes to the group's PDS, in the background. At startup the service retries any badge writes still pending from before the restart, one group at a time and for at most 60 seconds per group, waiting for work already running for that group included; it opens no new awards. Failures appear in the logs as `membership badge: ...` warnings.
- Before an imported group's first award, the service reads the award records already in its repo (at most 10,000 of any kind), so a group destroyed and imported again takes over its old awards instead of duplicating them. Registered groups and groups that existed before this release skip this reading. Until the reading succeeds the group gets no awards and the service retries by itself: `could not read existing award records` (a failed request) is retried after about 10 seconds, up to five times in a row; `gave up reading the group's existing award records` (an endless listing or more records than the limits allow, or repeated failures) after a minute, doubling up to an hour. An imported group that really has more than 10,000 award records never gets past this; `docs/deployment.md` (Membership badge takeover) has a command to mark its takeover done.
- `group.destroy` now spends up to about 30 seconds, counted from the call, ending the group's published awards before it removes the group, and, with the time left, deleting the membership awards members planted through `createRecord`/`putRecord` before those refused them. Any it could not check is logged with its URI (`group destroyed before every award record members wrote was checked`); delete those by hand. In a group that is not destroyed such planted awards stay until an admin deletes them with `deleteRecord`; `docs/deployment.md` (Membership awards planted in older groups) shows how to list the candidates.
- Responses larger than 4 MiB from a group's PDS are now refused.
