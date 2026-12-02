---
'@hypercerts-org/certified-group-service': minor
---

Add the `app.certified.group.settings.get` and `app.certified.group.settings.set` definitions, the `eraseHistory` input on `app.certified.group.member.remove`, and the `membershipAward` field on `app.certified.group.member.list` members.

**Client app developers:** call `app.certified.group.settings.get` / `settings.set` to read or change a group's `membershipVisibility` (`public`, `memberChoice`, `none`); `settings.set` returns an optional `membershipAwards` object (`backfilled`, `written`, `pending`). Pass `eraseHistory: true` to `member.remove` to delete a member's badge awards instead of ending them. `member.list` members now have an optional `membershipAward` strong reference (`uri`, `cid`). All additions are optional fields or new methods; existing calls are unchanged.
