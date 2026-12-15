import { readBoundedResponse, ResponseBodyTooLargeError } from '../readBoundedResponse'
import { registerTelemetryErrorReporter } from '../../telemetry/runtime'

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

  it.each([
    { name: 'declared overflow', text: 'abcdef', maxBytes: 4, truncate: false, declaredLength: '6', overflow: true },
    { name: 'streamed overflow', text: 'abcdef', maxBytes: 4, truncate: false, declaredLength: '3', overflow: true },
    { name: 'partial truncation', text: 'abcdef', maxBytes: 4, truncate: true, declaredLength: '6', overflow: false },
    { name: 'exact truncation', text: 'abcd', maxBytes: 4, truncate: true, declaredLength: '4', overflow: false },
    { name: 'zero-byte truncation', text: 'abcd', maxBytes: 0, truncate: true, declaredLength: '4', overflow: false },
  ])('reports a rejecting cancel without changing $name', async ({ text, maxBytes, truncate, declaredLength, overflow }) => {
    const cancellationError = new Error('stream cleanup failed')
    const reporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(reporter)
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encode(text))
      },
      cancel() {
        return Promise.reject(cancellationError)
      },
    }), { headers: { 'content-length': declaredLength } })

    try {
      const read = readBoundedResponse(response, { maxBytes, truncate })
      if (overflow) await expect(read).rejects.toBeInstanceOf(ResponseBodyTooLargeError)
      else await expect(read).resolves.toEqual(encode(text.slice(0, maxBytes)))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reporter).toHaveBeenCalledWith(cancellationError, {
        module: 'http', code: 'http.response_body_cancel_failed',
      })
      expect(reporter).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  it('reports a rejecting abort cancellation while preserving the original abort reason', async () => {
    const cancellationError = new Error('stream cleanup failed')
    const abortReason = new Error('read aborted')
    const reporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(reporter)
    const response = new Response(new ReadableStream({
      cancel() {
        return Promise.reject(cancellationError)
      },
    }))
    const controller = new AbortController()

    try {
      const read = readBoundedResponse(response, { maxBytes: 4, signal: controller.signal })
      controller.abort(abortReason)
      await expect(read).rejects.toBe(abortReason)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reporter).toHaveBeenCalledWith(cancellationError, {
        module: 'http', code: 'http.response_body_cancel_failed',
      })
      expect(response.body?.locked).toBe(false)
    } finally {
      unregister()
    }
  })
})
