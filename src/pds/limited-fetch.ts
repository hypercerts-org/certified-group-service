/**
 * A `fetch` that refuses responses larger than a fixed size.
 *
 * The group's PDS is whatever server the group's account lives on — for an
 * imported group, a server its importer chose. The service reads responses from
 * it (record listings for membership badges, among others), so a response must
 * not be able to make the process buffer an unbounded amount of memory. The body
 * is read in chunks and the request abandoned as soon as it passes the limit; a
 * declared `content-length` over the limit is refused before reading anything.
 */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`response from the PDS exceeded ${maxBytes} bytes`)
  }
}

/** Status codes whose responses cannot carry a body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304])

export function sizeLimitedFetch(
  maxBytes: number,
  inner: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const res = await inner(input, init)
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel()
      throw new ResponseTooLargeError(maxBytes)
    }
    if (!res.body || NULL_BODY_STATUSES.has(res.status)) return res

    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new ResponseTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
    return new Response(Buffer.concat(chunks), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}
