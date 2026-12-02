/**
 * Runs async operations one at a time per group DID, in the order they were
 * queued.
 *
 * `run` chains callbacks per group, so each starts only once everything queued
 * before it on that group has settled, and sees its committed result. A plain
 * promise queue: it serializes within one process only, which is what the
 * single-writer per-group SQLite model already assumes. One operation throwing
 * does not stop the queue.
 */
export class PerGroupQueue {
  /** Tail of the pending chain per group; absent when the group is idle. */
  private tails = new Map<string, Promise<void>>()

  /** Run `fn` once every operation queued before it on `groupDid` has settled. */
  async run<T>(groupDid: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(groupDid) ?? Promise.resolve()
    // `previous` is always a settled-swallowing tail, so it never rejects and
    // `fn` always runs: one operation throwing must not wedge the group's queue.
    const result = previous.then(fn)
    const tail = result.then(
      () => {},
      () => {},
    )
    this.tails.set(groupDid, tail)
    try {
      return await result
    } finally {
      // Drop the entry once this is the last queued operation, so the map does
      // not grow one permanent entry per group the process ever touches.
      if (this.tails.get(groupDid) === tail) this.tails.delete(groupDid)
    }
  }
}
