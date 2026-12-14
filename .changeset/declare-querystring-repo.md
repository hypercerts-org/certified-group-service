---
'group-service': patch
'@hypercerts-org/certified-group-service': patch
---

Generated clients now type and validate the group on the querystring of group procedures, which API-key requests need.

**Affects:** Client app developers

**Client app developers:**

- `repo.createRecord`, `repo.putRecord`, `repo.deleteRecord`, `repo.applyWrites`, `member.add`, `member.remove`, `role.set`, `ownershipTransfer.propose`, `ownershipTransfer.accept`, `ownershipTransfer.cancel`, `keys.create` and `keys.delete` now declare an optional `repo` querystring parameter (a handle or DID), as `repo.uploadBlob` and `group.destroy` already did. In the bindings package, pass it in the call options (`{ params: { repo } }`); it is now typed and validated client-side.
- API-key requests must send `repo` there, because the key is checked before the body is read. If the body also carries `repo`, it must name the same group. `keys.create`, `keys.delete` and `ownershipTransfer.accept` still reject API keys.
- Service-auth JWT calls are unchanged: keep `repo` in the body. If you also send the querystring `repo`, the JWT `aud` must be the service DID (otherwise `401 jwt audience does not match service did`); the default proxied flow with `aud` = group DID cannot send it.
- A malformed querystring `repo` (a nonempty value that is not a handle or DID, or sent twice) is now refused on the `app.certified.group.*` methods above with `400 InvalidRequest` ("repo must be a valid did or a handle") instead of `401` (or being ignored, if repeated). An empty `?repo=` still counts as omitted. The `com.atproto.repo.*` aliases are unchanged.
