import { PerGroupQueue } from '../per-group-queue.js'

/**
 * Per-group serialization boundary for ownership operations.
 *
 * Ownership flows are read-modify-write sequences spanning several `await`s:
 * `propose` checks the caller is the owner, then checks membership, then writes
 * the proposal; `accept` reads the proposal, then the current owner, then
 * transfers; `admin.setOwner` reads the current owner, then transfers, then
 * invalidates any proposal. Each individual statement is atomic (better-sqlite3
 * is synchronous, so a `raw.transaction(...)` cannot be interleaved), but whole
 * handlers do interleave at their `await` boundaries — so one operation can act
 * on state another has already invalidated. Concretely, without this: an owner
 * demoted by `admin.setOwner` mid-`propose` still writes a proposal, and an
 * `accept` that read a proposal before `setOwner` ran reverses the operator's
 * reassignment.
 *
 * `run` (a {@link PerGroupQueue}) chains callbacks per group DID, so those
 * sequences execute one at a time and each sees the previous one's committed
 * result. It serializes handlers inside one process only, which is what the
 * single-writer per-group SQLite model already assumes.
 *
 * Hold it around validation plus mutation, and nothing else: identity and handle
 * resolution (network I/O) belong outside, or an unreachable PDS stalls every
 * ownership operation on that group.
 */
export class OwnershipLock extends PerGroupQueue {}
