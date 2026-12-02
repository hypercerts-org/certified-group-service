---
'group-service': minor
---

Groups now publish each member's membership as a public "Group member" badge, marked as ended when they leave; admins can choose whether badges are published.

**Affects:** End users, Client app developers, Operators

**End users:**

- Joining a group now publishes a public record in the group's account saying you are a member, with your role if you are an admin or the owner and the date you joined. Anyone can read it, as with all records in the group's account.
- When you leave or are removed, the record is kept but marked as ended on that date. An admin or owner removing you can instead delete every membership record you ever had in that group. If you are a plain member, you cannot delete the records yourself when leaving; ask an admin.
- A group's admins can choose `public` (the default), `memberChoice` (records are still published, and apps should only show the membership once you have accepted it), or `none` (no new records).

**Client app developers:**

- The group service writes `app.certified.badge.definition` and `app.certified.badge.award` records (hypercerts lexicon) into the group's repo with the group's credentials. The definition is at `at://<groupDid>/app.certified.badge.definition/2222222222222` in every group; awards have one TID record key per membership period. Read them from the group's PDS like any other record. Do not edit or delete them through `app.certified.group.repo.*`: the service would overwrite the change.
- New `app.certified.group.settings.get` (query, any member) and `app.certified.group.settings.set` (procedure, admin) read and change `membershipVisibility`: `public`, `memberChoice` or `none`. An unknown value returns `400 InvalidMembershipVisibility`. Both are key-accessible with the matching `rpc:` scope.
- `settings.set` with `public` or `memberChoice` also backfills awards for current members who have none and retries failed writes; it returns the counts in `membershipAwards`. Calling it once is how a group created before this release gets its awards.
- `app.certified.group.member.remove` takes an optional `eraseHistory` boolean (default `false`). `false` ends the member's award by setting `validUntil`; `true` deletes all of their awards and needs the admin or owner role, also when removing yourself (`403 Forbidden` otherwise).
- `app.certified.group.member.list` items carry `membershipAward` (`uri`, `cid`) once the member's award has been published.
- Badge writes never fail `member.add`, `member.remove`, `role.set`, `register` or `import`: a failed write is logged and retried on the group's next membership change or `settings.set`.
- New audit action `settings.set` with detail `{ membershipVisibility, previousMembershipVisibility }`; `member.remove` detail gains `eraseHistory: true` when it was set.

See `docs/api-reference.md` (Group settings, Membership badges) for shapes.

**Operators:** per-group migration `006_membership_badges` adds the `group_settings` and `membership_awards` tables; it runs automatically when each group's database is opened. Existing groups publish nothing until an admin calls `app.certified.group.settings.set`; nothing is backfilled at startup. Every membership change now makes extra record writes to the group's PDS, and a failing write appears in the logs as `membership badge: ...` warnings.
