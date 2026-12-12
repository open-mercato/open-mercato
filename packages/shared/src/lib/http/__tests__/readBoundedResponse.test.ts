import { readBoundedResponse, ResponseBodyTooLargeError } from '../readBoundedResponse'

const encode = (text: string) => new TextEncoder().encode(text)

describe('readBoundedResponse', () => {
  it('returns an empty result for a bodyless response', async () => {
    await expect(readBoundedResponse(new Response(null), { maxBytes: 0 })).resolves.toEqual(new Uint8Array())
  })

  it('accepts a response exactly at the byte limit', async () => {
    await expect(readBoundedResponse(new Response('a€'), { maxBytes: 4 })).resolves.toEqual(encode('a€'))
  })

  it('uses the decoded body size when fetch preserves the encoded content length', async () => {
    const response = new Response('a€', {
      headers: { 'content-encoding': 'gzip', 'content-length': '24' },
    })

    await expect(readBoundedResponse(response, { maxBytes: 4 })).resolves.toEqual(encode('a€'))
  })

  it('refuses a declared oversize without consuming the body', async () => {
    const pull = jest.fn()
    const cancel = jest.fn()
    const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
      headers: { 'content-length': '9' },
    })

    await expect(readBoundedResponse(response, { maxBytes: 4 })).rejects.toBeInstanceOf(ResponseBodyTooLargeError)
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('checks the actual incrementally received byte count', async () => {
    const cancel = jest.fn()
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encode('abc'))
        controller.enqueue(encode('def'))
      },
      cancel,
    }), { headers: { 'content-length': '3' } })

    await expect(readBoundedResponse(response, { maxBytes: 4 })).rejects.toBeInstanceOf(ResponseBodyTooLargeError)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(response.body?.locked).toBe(false)
  })

  it('returns the bounded prefix in truncate mode', async () => {
    const cancel = jest.fn()
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encode('ab'))
        controller.enqueue(encode('cdef'))
      },
      cancel,
    }), { headers: { 'content-length': '6' } })

    await expect(readBoundedResponse(response, { maxBytes: 4, truncate: true })).resolves.toEqual(encode('abcd'))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending read when its signal aborts', async () => {
    const cancel = jest.fn()
    const response = new Response(new ReadableStream({ cancel }))
    const controller = new AbortController()
    const read = readBoundedResponse(response, { maxBytes: 4, signal: controller.signal })

    controller.abort()

    await expect(read).rejects.toBe(controller.signal.reason)
    expect(cancel).toHaveBeenCalledWith(controller.signal.reason)
    expect(response.body?.locked).toBe(false)
  })
})
