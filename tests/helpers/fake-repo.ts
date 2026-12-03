import { XRPCError, ResponseType } from '@atproto/xrpc'

type RecordValue = Record<string, unknown>
type Write = {
  $type: string
  collection: string
  rkey: string
  value?: RecordValue
}

/**
 * An in-memory stand-in for groups' PDSes, keyed by record URI, for tests that
 * need to see what the service wrote. `failOn` makes a PDS method throw a 500;
 * with `land: true` the write is applied first, as when a response is lost.
 */
export function fakeRepo() {
  const records = new Map<string, RecordValue>()
  const calls: Array<{ method: string; groupDid: string; input: unknown }> = []
  let failure: { method: string; land: boolean; groupDid?: string; times: number } | undefined
  let rkeySeq = 0

  const fail = () => new XRPCError(ResponseType.InternalServerError, 'boom', 'InternalServerError')
  const shouldFail = (method: string, groupDid: string) =>
    failure !== undefined &&
    failure.times > 0 &&
    failure.method === method &&
    (failure.groupDid === undefined || failure.groupDid === groupDid)

  /** Run a PDS method: maybe fail before or after applying it. */
  const run = <T>(method: string, groupDid: string, input: unknown, apply: () => T): T => {
    calls.push({ method, groupDid, input })
    if (shouldFail(method, groupDid)) {
      failure!.times--
      if (failure!.land) apply()
      throw fail()
    }
    return apply()
  }

  const agentFor = (groupDid: string) => ({
    com: {
      atproto: {
        repo: {
          createRecord: async (input: {
            repo: string
            collection: string
            rkey?: string
            record: RecordValue
          }) =>
            run('createRecord', groupDid, input, () => {
              const uri = `at://${input.repo}/${input.collection}/${input.rkey ?? `gen${++rkeySeq}`}`
              records.set(uri, input.record)
              return { data: { uri, cid: `cid-${uri}` } }
            }),
          putRecord: async (input: {
            repo: string
            collection: string
            rkey: string
            record: RecordValue
          }) =>
            run('putRecord', groupDid, input, () => {
              const uri = `at://${input.repo}/${input.collection}/${input.rkey}`
              records.set(uri, input.record)
              return { data: { uri, cid: `cid-${uri}` } }
            }),
          deleteRecord: async (input: { repo: string; collection: string; rkey: string }) =>
            run('deleteRecord', groupDid, input, () => {
              records.delete(`at://${input.repo}/${input.collection}/${input.rkey}`)
              return { data: {} }
            }),
          applyWrites: async (input: { repo: string; writes: Write[] }) =>
            run('applyWrites', groupDid, input, () => {
              // Atomic, like the PDS: check everything first, then apply.
              for (const w of input.writes) {
                const uri = `at://${input.repo}/${w.collection}/${w.rkey}`
                const exists = records.has(uri)
                if (w.$type.endsWith('#create') ? exists : !exists) {
                  throw new XRPCError(
                    ResponseType.InvalidRequest,
                    `bad write ${uri}`,
                    'InvalidRequest',
                  )
                }
              }
              const results = input.writes.map((w) => {
                const uri = `at://${input.repo}/${w.collection}/${w.rkey}`
                if (w.$type.endsWith('#delete')) {
                  records.delete(uri)
                  return { $type: 'com.atproto.repo.applyWrites#deleteResult' }
                }
                records.set(uri, w.value!)
                return { $type: `${w.$type}Result`, uri, cid: `cid-${uri}` }
              })
              return { data: { results } }
            }),
        },
      },
    },
  })

  return {
    records,
    calls,
    /** Make the next `times` calls of `method` fail (optionally for one group, optionally after landing). */
    failOn(method: string, options: { land?: boolean; groupDid?: string; times?: number } = {}) {
      failure = {
        method,
        land: options.land ?? false,
        groupDid: options.groupDid,
        times: options.times ?? 1,
      }
    },
    /** Records in `collection`, as [uri, value] pairs. */
    inCollection(collection: string): Array<[string, RecordValue]> {
      return [...records].filter(([uri]) => uri.split('/')[3] === collection)
    },
    pdsAgents: {
      get: async (groupDid: string) => agentFor(groupDid),
      withAgent: async <T>(groupDid: string, fn: (agent: any) => Promise<T>) =>
        fn(agentFor(groupDid)),
      invalidate: () => {},
    },
  }
}
