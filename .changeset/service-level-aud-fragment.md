---
'group-service': minor
---

Apps can now use narrowly scoped sign-in permissions when listing a user's groups, creating a group, or importing an account as a group.

**Affects:** Client app developers

**Client app developers:** `app.certified.groups.membership.list`, `app.certified.group.register` and `app.certified.group.import` now accept a service-auth JWT whose `aud` is `did:web:<host>#certified_group_service`, as group-scoped methods already did. Previously they accepted only the bare service DID, which blocked moving from the `transition:generic` OAuth scope to granular `rpc:` scopes (whose `aud` must carry the service-id fragment). The bare service DID keeps working, so no change is needed. A token whose only fault is its `aud` is still rejected with `401 jwt audience does not match service did` (`BadJwtAudience`), as before.
