---
'group-service': minor
'@hypercerts-org/certified-group-service': minor
---

Apps can now save several related records to a group in one step, so a change either fully succeeds or leaves nothing behind.

**Affects:** Client app developers

**Client app developers:** new procedure `app.certified.group.repo.applyWrites` (alias `com.atproto.repo.applyWrites`), mirroring `com.atproto.repo.applyWrites`. See `docs/api-reference.md`.

- Up to 200 `#create`, `#update` and `#delete` writes, committed atomically by the group's PDS. Optional `validate` and `swapCommit` are forwarded.
- Each write is authorized like the matching single-record call (`createRecord`, `putOwnRecord` / `putAnyRecord`, `putRecord:profile`, `deleteOwnRecord` / `deleteAnyRecord`), and API keys need the matching `repo:<collection>?action=…` scope for every write. If any write is refused, the whole batch fails with `403` before anything is written.
- `#create` fails the batch if the key already exists and `#update` fails it if the record does not. The PDS reports both as a server error, surfaced as `502 UpstreamFailure` with nothing written, so use `#update` only for existing records. A `502` from an unreachable PDS has an unknown outcome: check the repository before retrying.
- The bindings package exports the new method.
