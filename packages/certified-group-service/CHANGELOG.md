# @hypercerts-org/certified-group-service

## 0.3.1

### Patch Changes

- [#122](https://github.com/hypercerts-org/certified-group-service/pull/122) [`38f9d5c`](https://github.com/hypercerts-org/certified-group-service/commit/38f9d5c5329cdbcb4aab1b0213ded1b4bf91ff44) Thanks [@Kzoeps](https://github.com/Kzoeps)! - Generated clients now type and validate the group on the querystring of group procedures, which API-key requests need.

  **Affects:** Client app developers

  **Client app developers:**
  - `repo.createRecord`, `repo.putRecord`, `repo.deleteRecord`, `repo.applyWrites`, `member.add`, `member.remove`, `role.set`, `ownershipTransfer.propose`, `ownershipTransfer.accept`, `ownershipTransfer.cancel`, `keys.create` and `keys.delete` now declare an optional `repo` querystring parameter (a handle or DID), as `repo.uploadBlob` and `group.destroy` already did. In the bindings package, pass it in the call options (`{ params: { repo } }`); it is now typed and validated client-side.
  - API-key requests must send `repo` there, because the key is checked before the body is read. If the body also carries `repo`, it must name the same group. `keys.create`, `keys.delete` and `ownershipTransfer.accept` still reject API keys.
  - Service-auth JWT calls are unchanged: keep `repo` in the body. If you also send the querystring `repo`, the JWT `aud` must be the service DID (otherwise `401 jwt audience does not match service did`); the default proxied flow with `aud` = group DID cannot send it.
  - A malformed querystring `repo` (a nonempty value that is not a handle or DID, or sent twice) is now refused on the `app.certified.group.*` methods above with `400 InvalidRequest` ("repo must be a valid did or a handle") instead of `401` (or being ignored, if repeated). An empty `?repo=` still counts as omitted. The `com.atproto.repo.*` aliases are unchanged.

## 0.3.0

### Minor Changes

- [#116](https://github.com/hypercerts-org/certified-group-service/pull/116) [`7a8b3b7`](https://github.com/hypercerts-org/certified-group-service/commit/7a8b3b79a847aa6acfa9a7ed15f765907ef56f50) Thanks [@kristoferlund](https://github.com/kristoferlund)! - Apps can now save several related records to a group in one step, so a change either fully succeeds or leaves nothing behind.

  **Affects:** Client app developers

  **Client app developers:** new procedure `app.certified.group.repo.applyWrites` (alias `com.atproto.repo.applyWrites`), mirroring `com.atproto.repo.applyWrites`. See `docs/api-reference.md`.
  - Up to 200 `#create`, `#update` and `#delete` writes, committed atomically by the group's PDS. Optional `validate` and `swapCommit` are forwarded.
  - Each write is authorized like the matching single-record call (`createRecord`, `putOwnRecord` / `putAnyRecord`, `putRecord:profile`, `deleteOwnRecord` / `deleteAnyRecord`), and API keys need the matching `repo:<collection>?action=…` scope for every write. If any write is refused, the whole batch fails with `403` before anything is written.
  - `#create` fails the batch if the key already exists and `#update` fails it if the record does not. The PDS reports both as a server error, surfaced as `502 UpstreamFailure` with nothing written, so use `#update` only for existing records. A `502` from an unreachable PDS has an unknown outcome: check the repository before retrying.
  - The bindings package exports the new method.

## 0.2.0

### Minor Changes

- [#111](https://github.com/hypercerts-org/certified-group-service/pull/111) [`3df9ac2`](https://github.com/hypercerts-org/certified-group-service/commit/3df9ac243543a1dd89c4a190dd73e761dbb651a7) Thanks [@kristoferlund](https://github.com/kristoferlund)! - Export `com.atproto.server.getServiceAuth` alongside the CGS `app.*` namespace so client apps can mint service-auth tokens from a user's PDS without maintaining a separate local Lexicon build.

  **Client app developers:** import `com` from `@hypercerts-org/certified-group-service` and pass `com.atproto.server.getServiceAuth` to your `@atproto/lex` PDS client (`aud`, `lxm`, optional `exp`) to mint single-use bearer tokens for CGS calls. If your app was generating `com.atproto.server.getServiceAuth` locally via `lex install` / `lex build`, you can remove that local codegen step and import it directly from this package. Deprecated `com.atproto.repo.*` proxy stubs remain excluded.

## 0.1.0

### Minor Changes

- [#107](https://github.com/hypercerts-org/certified-group-service/pull/107) [`fab4bc2`](https://github.com/hypercerts-org/certified-group-service/commit/fab4bc22549610fcfcf22e94be29b66f21c74248) Thanks [@kristoferlund](https://github.com/kristoferlund)! - First release of `@hypercerts-org/certified-group-service`: TypeScript XRPC definitions and types for the Certified Group Service (CGS), for use with the [`@atproto/lex`](https://www.npmjs.com/package/@atproto/lex) client. Every CGS-owned endpoint under `app.certified.group.*` and `app.certified.groups.*` is at its NSID path (`cgs.call(app.certified.groups.membership.list, { limit: 100 })`), with typed parameters, inputs, and outputs. Install it with its peer dependency, `@atproto/lex` `^0.4.2`.
