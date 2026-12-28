import { classifyOutboundError } from '../error-classification'
import {
  buildFailedInboundMessage,
  DEFAULT_MIME_PARSE_TIMEOUT_MS,
  isMimeParseError,
  MimeParseError,
  parseMimeWithTimeout,
  resolveMimeParseTimeoutMs,
} from '../parse-mime'

describe('parseMimeWithTimeout', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS
    delete process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
  })

  it('resolves when the parser settles within the limit', async () => {
    const parsed = await parseMimeWithTimeout(
      Buffer.from('Subject: hello\r\n\r\nworld', 'utf-8'),
      async () => ({ subject: 'hello', text: 'world' }),
      { timeoutMs: 500 },
    )
    expect(parsed).toEqual({ subject: 'hello', text: 'world' })
  })

  it('rejects with a non-transient MimeParseError when the parser never settles', async () => {
    const startedAt = Date.now()
    let caught: unknown
    try {
      await parseMimeWithTimeout(
        Buffer.from('raw', 'utf-8'),
        () => new Promise(() => {}),
        { timeoutMs: 50 },
      )
    } catch (error) {
      caught = error
    }
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(isMimeParseError(caught)).toBe(true)
    const mimeError = caught as MimeParseError
    expect(mimeError.code).toBe('mime_parse_timeout')
    expect(mimeError.transient).toBe(false)
    expect(mimeError.timeoutMs).toBe(50)
    expect(classifyOutboundError(mimeError).transient).toBe(false)
  })

  it('wraps async parser failures as non-transient MimeParseError even when the message looks transient', async () => {
    let caught: unknown
    try {
      await parseMimeWithTimeout(
        Buffer.from('raw', 'utf-8'),
        async () => {
          throw new Error('stream timed out with unexpected close')
        },
        { timeoutMs: 500 },
      )
    } catch (error) {
      caught = error
    }
    expect(isMimeParseError(caught)).toBe(true)
    const mimeError = caught as MimeParseError
    expect(mimeError.code).toBe('mime_parse_failed')
    expect(mimeError.transient).toBe(false)
    expect(classifyOutboundError(mimeError).transient).toBe(false)
  })

  it('wraps synchronous parser throws as non-transient MimeParseError', async () => {
    let caught: unknown
    try {
      await parseMimeWithTimeout(
        Buffer.from('raw', 'utf-8'),
        () => {
          throw new Error('corrupt header')
        },
        { timeoutMs: 500 },
      )
    } catch (error) {
      caught = error
    }
    expect(isMimeParseError(caught)).toBe(true)
    expect((caught as MimeParseError).code).toBe('mime_parse_failed')
    expect((caught as MimeParseError).transient).toBe(false)
  })

  it('does not leak an unhandled rejection if the parser rejects after the deadline', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectLater!: (err: Error) => void
      const hanging = new Promise<never>((_resolve, reject) => {
        rejectLater = reject
      })
      await expect(
        parseMimeWithTimeout(Buffer.from('raw', 'utf-8'), () => hanging, { timeoutMs: 30 }),
      ).rejects.toMatchObject({ name: 'MimeParseError', code: 'mime_parse_timeout', transient: false })

      rejectLater(new Error('late rejection'))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('resolves timeout from explicit option, env var, and safe clamps', () => {
    expect(resolveMimeParseTimeoutMs()).toBe(DEFAULT_MIME_PARSE_TIMEOUT_MS)
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '1200'
    expect(resolveMimeParseTimeoutMs()).toBe(1200)
    expect(resolveMimeParseTimeoutMs(250)).toBe(250)
    expect(resolveMimeParseTimeoutMs(1)).toBe(10)
    expect(resolveMimeParseTimeoutMs(999_999)).toBe(300_000)
    expect(resolveMimeParseTimeoutMs(-5)).toBe(DEFAULT_MIME_PARSE_TIMEOUT_MS)
  })
})

describe('buildFailedInboundMessage', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
  })

  it('produces a bounded FailedInboundMessage payload with truncated rawBody', () => {
    process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES = '32'
    const error = new MimeParseError('MIME parser exceeded the 200ms limit', {
      code: 'mime_parse_timeout',
      timeoutMs: 200,
    })
    const failed = buildFailedInboundMessage({
      externalMessageId: 'imap:10@alice@example.com',
      externalUid: '10',
      error,
      rawMessage: Buffer.from('A'.repeat(100), 'utf-8'),
      channelMetadata: { uid: 10 },
    })
    expect(failed.externalMessageId).toBe('imap:10@alice@example.com')
    expect(failed.externalUid).toBe('10')
    expect(failed.errorClass).toBe('MimeParseError')
    expect(failed.errorMessage).toBe('MIME parser exceeded the 200ms limit')
    expect(failed.rawBody).toBe(`${'A'.repeat(32)}…[truncated]`)
    expect(failed.channelMetadata).toEqual({ uid: 10 })
  })
})
