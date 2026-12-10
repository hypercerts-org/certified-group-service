---
'group-service': minor
---

Breaking: only admins can create, change or delete a group's profile and organization details.

**Affects:** End users, Client app developers

**End users:** members who are not admins can no longer set up the group's profile or organization details when none exist yet, or delete them. Before, a member could create one of these and then edit or delete it.

**Client app developers:** the group's profile records are the records in `app.bsky.actor.profile`, `app.certified.actor.profile` and `app.certified.actor.organization`. Their lexicons allow only the key `self`, and the rule applies at any key, so members can no longer add stray records to these collections either.

- Creating, updating or deleting one of them now requires admin through `createRecord`, `putRecord`, `deleteRecord` and `app.certified.group.repo.applyWrites`, whoever created it. A member gets `403`. Updating `app.bsky.actor.profile` was already admin-only.
- New RBAC operations `createRecord:profile` and `deleteRecord:profile` appear in the audit log next to `putRecord:profile`. API keys need the matching `repo:<collection>?action=create`, `update` or `delete` scope.
- These records no longer get an authorship entry when created.
- An admin API key that creates one of the two certified records with `putRecord` now needs `update` scope, as the Bluesky profile already did; through `createRecord` or `applyWrites` it needs `create`.
