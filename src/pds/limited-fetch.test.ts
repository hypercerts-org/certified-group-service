import { describe, it, expect } from 'vitest'
import { AtpAgent } from '@atproto/api'
import { sizeLimitedFetch, ResponseTooLargeError } from './limited-fetch.js'

/** A fetch answering every request with `body`, optionally streamed in chunks. */
function fakeFetch(body: string, init: { chunks?: number; contentLength?: boolean } = {}) {
  let cancelled = false
  const fetch = (async () => {
    const bytes = new TextEncoder().encode(body)
    const parts = init.chunks ?? 1
    const size = Math.ceil(bytes.length / parts)
    let i = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i * size >= bytes.length) return controller.close()
        controller.enqueue(bytes.slice(i * size, (i + 1) * size))
        i++
      },
      cancel() {
        cancelled = true
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(init.contentLength ? { 'content-length': String(bytes.length) } : {}),
      },
    })
  }) as typeof globalThis.fetch
  return { fetch, wasCancelled: () => cancelled }
}

describe('sizeLimitedFetch', () => {
  it('passes a response within the limit through unchanged', async () => {
    const { fetch } = fakeFetch('{"ok":true}', { chunks: 3 })
    const res = await sizeLimitedFetch(100, fetch)('https://pds.example.com/x')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.json()).toEqual({ ok: true })
  })

  it('stops reading and cancels once a streamed body passes the limit', async () => {
    const { fetch, wasCancelled } = fakeFetch('x'.repeat(5000), { chunks: 50 })
    await expect(sizeLimitedFetch(1000, fetch)('https://pds.example.com/x')).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    )
    expect(wasCancelled()).toBe(true)
  })

  it('refuses a declared content-length over the limit without reading the body', async () => {
    const { fetch, wasCancelled } = fakeFetch('x'.repeat(5000), { contentLength: true })
    await expect(sizeLimitedFetch(1000, fetch)('https://pds.example.com/x')).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    )
    expect(wasCancelled()).toBe(true)
  })

  it('leaves a response without a body alone', async () => {
    const inner = (async () => new Response(null, { status: 204 })) as typeof globalThis.fetch
    const res = await sizeLimitedFetch(10, inner)('https://pds.example.com/x')
    expect(res.status).toBe(204)
  })

  it('makes an agent call fail instead of buffering an oversized listRecords page', async () => {
    const huge = JSON.stringify({
      records: [{ uri: 'at://x', cid: 'y', value: { junk: 'z'.repeat(20_000) } }],
    })
    const { fetch } = fakeFetch(huge, { chunks: 20 })
    const agent = new AtpAgent({
      service: 'https://pds.example.com',
      fetch: sizeLimitedFetch(4096, fetch),
    })
    await expect(
      agent.com.atproto.repo.listRecords({
        repo: 'did:plc:x',
        collection: 'app.certified.badge.award',
      }),
    ).rejects.toThrow(/exceeded 4096 bytes/)
  })
})
