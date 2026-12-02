---
'@hypercerts-org/certified-group-service': minor
---

Add the `app.certified.group.settings.get` and `app.certified.group.settings.set` definitions, the `eraseHistory` input on `app.certified.group.member.remove`, the `membershipAward` field on `app.certified.group.member.list` members, and the `ReservedRecord` error on `app.certified.group.repo.createRecord`, `putRecord` and `deleteRecord`.

**Client app developers:** call `app.certified.group.settings.get` / `settings.set` to read or change a group's `membershipVisibility` (`public`, `memberChoice`, `none`); `settings.set` returns an optional `membershipAwards` object (`backfilled`, `queued`) describing what it queued. Pass `eraseHistory: true` to `member.remove` to delete a member's badge awards instead of ending them, also for a former member who still has awards. `member.list` members now have an optional `membershipAward` strong reference (`uri`, `cid`); match it by `uri`, as its `cid` changes when the member's role does. `repo.createRecord`, `putRecord` and `deleteRecord` can now fail with `ReservedRecord` when the write targets a membership badge record. All additions are optional fields, new methods or a new error name; existing calls are unchanged.
