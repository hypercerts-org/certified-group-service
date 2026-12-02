import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import { XRPCError } from '@atproto/xrpc'
import type { AppContext } from '../../src/context.js'

export type FakePdsOp = 'getRecord' | 'listRecords' | 'putRecord' | 'deleteRecord' | 'createRecord'

const READS: readonly FakePdsOp[] = ['getRecord', 'listRecords']

interface StoredRecord {
  cid: string
  value: Record<string, unknown>
}

interface RecordInput {
  repo: string
  collection: string
  rkey?: string
  record?: Record<string, unknown>
  /** Compare-and-swap: the CID the record must have now, or null for "must not exist". */
  swapRecord?: string | null
}

/** Real dag-cbor CID of a record, as a PDS would compute it. */
export function cidFor(record: Record<string, unknown>): string {
  const bytes = dagCbor.encode(record)
  // sha256.digest is synchronous for the node implementation.
  const digest = sha256.digest(bytes) as Awaited<ReturnType<typeof sha256.digest>>
  return CID.create(1, dagCbor.code, digest).toString()
}

/**
 * An in-memory stand-in for a group's PDS: the `com.atproto.repo` record methods
 * the group service calls, over a Map, with real CIDs. Tests read back what the
 * service wrote and can make any operation fail.
 */
export class FakePds {
  readonly records = new Map<string, StoredRecord>()
  readonly calls: Array<{ op: FakePdsOp; collection: string; rkey?: string }> = []
  /** Operations that throw a 502 until removed from the set. */
  readonly failing = new Set<FakePdsOp>()
  /**
   * Finer-grained failure: throw for any call this returns truthy for — a 502,
   * or the returned number as the status.
   */
  failWhen?: (op: FakePdsOp, input: RecordInput) => boolean | number
  /**
   * Replaces listRecords' answer (after the call is recorded and failure rules
   * applied), to play a misbehaving or hostile PDS.
   */
  listRecordsOverride?: (input: {
    repo: string
    collection: string
    limit?: number
    cursor?: string
  }) => Promise<{ records: unknown[]; cursor?: unknown }>
  /** Runs inside a write before it is applied (for interleaving tests). */
  beforeWrite?: (op: FakePdsOp, input: RecordInput) => Promise<void> | void
  private nextRkey = 0

  private key(repo: string, collection: string, rkey: string): string {
    return `${repo}/${collection}/${rkey}`
  }

  private async enter(op: FakePdsOp, input: RecordInput): Promise<void> {
    this.calls.push({ op, collection: input.collection, rkey: input.rkey })
    const failure = this.failing.has(op) || this.failWhen?.(op, input)
    if (failure) {
      const status = typeof failure === 'number' ? failure : 502
      throw new XRPCError(
        status,
        status === 502 ? 'UpstreamFailure' : 'InvalidRequest',
        `fake PDS: ${op} failed`,
      )
    }
    if (!READS.includes(op)) await this.beforeWrite?.(op, input)
  }

  /**
   * Apply `swapRecord` as a PDS does, when the write commits (after
   * `beforeWrite`, which like a real PDS ignores the caller's abort signal).
   */
  private checkSwap(input: RecordInput & { rkey: string }): void {
    if (input.swapRecord === undefined) return
    const current = this.records.get(this.key(input.repo, input.collection, input.rkey))
    const matches =
      input.swapRecord === null ? current === undefined : current?.cid === input.swapRecord
    if (!matches) throw new XRPCError(400, 'InvalidSwap', 'fake PDS: record was at another CID')
  }

  /** The stored record value at collection/rkey, or undefined. */
  get(collection: string, rkey: string, repo = 'did:plc:testgroup') {
    return this.records.get(this.key(repo, collection, rkey))
  }

  /** All stored records of a collection, as { rkey, cid, value }. */
  list(collection: string, repo = 'did:plc:testgroup') {
    const prefix = `${repo}/${collection}/`
    return [...this.records.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => ({ rkey: k.slice(prefix.length), ...v }))
  }

  /** Seed a record directly, as if written earlier. Returns its CID. */
  put(
    collection: string,
    rkey: string,
    value: Record<string, unknown>,
    repo = 'did:plc:testgroup',
  ) {
    const cid = cidFor(value)
    this.records.set(this.key(repo, collection, rkey), { cid, value })
    return cid
  }

  /** Calls made, of one operation, or every write when none is named. */
  writes(op?: FakePdsOp) {
    return this.calls.filter((c) => (op ? c.op === op : !READS.includes(c.op)))
  }

  agent() {
    const repo = {
      getRecord: async (input: { repo: string; collection: string; rkey: string }) => {
        await this.enter('getRecord', input)
        const found = this.records.get(this.key(input.repo, input.collection, input.rkey))
        if (!found) throw new XRPCError(400, 'RecordNotFound', 'Could not locate record')
        return {
          data: {
            uri: `at://${input.repo}/${input.collection}/${input.rkey}`,
            cid: found.cid,
            value: found.value,
          },
        }
      },
      listRecords: async (input: {
        repo: string
        collection: string
        limit?: number
        cursor?: string
      }) => {
        await this.enter('listRecords', input)
        if (this.listRecordsOverride) return { data: await this.listRecordsOverride(input) }
        const all = this.list(input.collection, input.repo).sort((a, b) =>
          a.rkey.localeCompare(b.rkey),
        )
        const start = input.cursor ? all.findIndex((r) => r.rkey > input.cursor!) : 0
        const page = start < 0 ? [] : all.slice(start, start + (input.limit ?? 50))
        return {
          data: {
            records: page.map((r) => ({
              uri: `at://${input.repo}/${input.collection}/${r.rkey}`,
              cid: r.cid,
              value: r.value,
            })),
            cursor: page.length > 0 ? page[page.length - 1].rkey : undefined,
          },
        }
      },
      putRecord: async (input: RecordInput & { rkey: string; record: Record<string, unknown> }) => {
        await this.enter('putRecord', input)
        this.checkSwap(input)
        const cid = this.put(input.collection, input.rkey, input.record, input.repo)
        return { data: { uri: `at://${input.repo}/${input.collection}/${input.rkey}`, cid } }
      },
      createRecord: async (input: RecordInput & { record: Record<string, unknown> }) => {
        const rkey = input.rkey ?? `fake${this.nextRkey++}`
        await this.enter('createRecord', { ...input, rkey })
        const cid = this.put(input.collection, rkey, input.record, input.repo)
        return { data: { uri: `at://${input.repo}/${input.collection}/${rkey}`, cid } }
      },
      deleteRecord: async (input: RecordInput & { rkey: string }) => {
        await this.enter('deleteRecord', input)
        this.checkSwap(input)
        this.records.delete(this.key(input.repo, input.collection, input.rkey))
        return { data: {} }
      },
    }
    return { com: { atproto: { repo } } }
  }

  /** A PdsAgentPool stand-in whose agent is this fake. */
  pool(): AppContext['pdsAgents'] {
    return {
      withAgent: async <T>(_did: string, fn: (agent: never) => Promise<T>) =>
        fn(this.agent() as never),
      get: async () => this.agent(),
      invalidate: () => {},
    } as unknown as AppContext['pdsAgents']
  }
}
