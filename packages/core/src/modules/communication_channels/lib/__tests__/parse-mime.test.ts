import { EventEmitter } from 'node:events'
import { classifyOutboundError } from '../error-classification'
import {
  buildFailedInboundMessage,
  createPageParseBudget,
  createSanitizedParseTelemetryError,
  DEFAULT_MIME_PARSE_TIMEOUT_MS,
  DEFAULT_PAGE_PARSE_BUDGET_MS,
  isMimeParseError,
  MimeParseError,
  parseMailStreamWithTimeout,
  parseMimeWithTimeout,
  resolveMimeParseTimeoutMs,
  resolvePageParseBudgetMs,
  type MailParserConstructor,
} from '../parse-mime'

describe('parseMimeWithTimeout', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS
    delete process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS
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

  it('resolves timeouts and page budgets from explicit options, env vars, and safe clamps', () => {
    expect(resolveMimeParseTimeoutMs()).toBe(DEFAULT_MIME_PARSE_TIMEOUT_MS)
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '1200'
    expect(resolveMimeParseTimeoutMs()).toBe(1200)
    expect(resolveMimeParseTimeoutMs(250)).toBe(250)
    expect(resolveMimeParseTimeoutMs(1)).toBe(10)
    expect(resolveMimeParseTimeoutMs(999_999)).toBe(300_000)
    expect(resolveMimeParseTimeoutMs(-5)).toBe(DEFAULT_MIME_PARSE_TIMEOUT_MS)

    expect(resolvePageParseBudgetMs()).toBe(DEFAULT_PAGE_PARSE_BUDGET_MS)
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '5000'
    expect(resolvePageParseBudgetMs()).toBe(5000)
    expect(resolvePageParseBudgetMs(999_999)).toBe(55_000)
    expect(createPageParseBudget(1000).budgetMs).toBe(1000)
  })

  it('recognizes cross-bundle MimeParseError instances structurally', () => {
    const crossBundle = Object.assign(new Error('limit exceeded'), {
      name: 'MimeParseError',
      code: 'mime_parse_timeout',
      transient: false,
    })
    expect(isMimeParseError(crossBundle)).toBe(true)
    expect(isMimeParseError(new Error('ordinary'))).toBe(false)
  })
})

describe('parseMailStreamWithTimeout', () => {
  it('surfaces splitter errors immediately and destroys the parser stream', async () => {
    const destroy = jest.fn()
    class FakeMailParser extends EventEmitter {
      splitter = new EventEmitter()
      read() {
        return null
      }
      end() {
        setImmediate(() => {
          this.splitter.emit('error', new Error('Too many child nodes'))
        })
      }
      destroy() {
        destroy()
      }
    }

    const startedAt = Date.now()
    let caught: unknown
    try {
      await parseMailStreamWithTimeout(
        Buffer.from('raw', 'utf-8'),
        FakeMailParser as unknown as MailParserConstructor,
        { timeoutMs: 5_000 },
      )
    } catch (error) {
      caught = error
    }

    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(isMimeParseError(caught)).toBe(true)
    expect((caught as MimeParseError).code).toBe('mime_parse_failed')
    expect((caught as MimeParseError).transient).toBe(false)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys a hanging MailParser stream and its inner streams (hasFailed, chunkedPassthrough, splitter, active attachment) on timeout', async () => {
    const destroy = jest.fn()
    const destroyPassthrough = jest.fn()
    const destroySplitter = jest.fn()
    const destroyAttachment = jest.fn()
    let instance!: { hasFailed: boolean }
    class HangingMailParser extends EventEmitter {
      hasFailed = false
      chunkedPassthrough = { destroy: destroyPassthrough }
      splitter = Object.assign(new EventEmitter(), { destroy: destroySplitter })
      private emittedAttachment = false
      constructor() {
        super()
        instance = this
      }
      read() {
        if (this.emittedAttachment) return null
        this.emittedAttachment = true
        const contentStream = Object.assign(new EventEmitter(), {
          read: () => null,
          destroy: destroyAttachment,
        })
        return { type: 'attachment', content: contentStream, filename: 'hung.bin', contentType: 'application/octet-stream' }
      }
      end() {
        setImmediate(() => this.emit('readable'))
      }
      destroy() {
        destroy()
      }
    }

    await expect(
      parseMailStreamWithTimeout(
        Buffer.from('raw', 'utf-8'),
        HangingMailParser as unknown as MailParserConstructor,
        { timeoutMs: 40 },
      ),
    ).rejects.toMatchObject({
      name: 'MimeParseError',
      code: 'mime_parse_timeout',
      transient: false,
    })
    expect(instance.hasFailed).toBe(true)
    expect(destroyAttachment).toHaveBeenCalledTimes(1)
    expect(destroyPassthrough).toHaveBeenCalledTimes(1)
    expect(destroySplitter).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('rejects and tears down streams when an attachment content stream emits an error', async () => {
    const destroy = jest.fn()
    const destroySplitter = jest.fn()
    class FailingAttachmentParser extends EventEmitter {
      hasFailed = false
      splitter = Object.assign(new EventEmitter(), { destroy: destroySplitter })
      private emitted = false
      read() {
        if (this.emitted) return null
        this.emitted = true
        const contentStream = Object.assign(new EventEmitter(), { read: () => null, destroy: jest.fn() })
        setImmediate(() => contentStream.emit('error', new Error('corrupt base64')))
        return { type: 'attachment', content: contentStream, filename: 'bad.bin' }
      }
      end() {
        setImmediate(() => this.emit('readable'))
      }
      destroy() {
        destroy()
      }
    }

    await expect(
      parseMailStreamWithTimeout(
        Buffer.from('raw', 'utf-8'),
        FailingAttachmentParser as unknown as MailParserConstructor,
        { timeoutMs: 5_000 },
      ),
    ).rejects.toMatchObject({
      name: 'MimeParseError',
      code: 'mime_parse_failed',
      transient: false,
    })
    expect(destroySplitter).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('catches synchronous throws inside EventEmitter callbacks and rejects with MimeParseError', async () => {
    const destroy = jest.fn()
    class SyncThrowReadParser extends EventEmitter {
      hasFailed = false
      splitter = new EventEmitter()
      read(): never {
        throw new RangeError('Invalid buffer length')
      }
      end() {
        setImmediate(() => this.emit('readable'))
      }
      destroy() {
        destroy()
      }
    }

    await expect(
      parseMailStreamWithTimeout(
        Buffer.from('raw', 'utf-8'),
        SyncThrowReadParser as unknown as MailParserConstructor,
        { timeoutMs: 5_000 },
      ),
    ).rejects.toMatchObject({
      name: 'MimeParseError',
      code: 'mime_parse_failed',
      transient: false,
    })
    expect(destroy).toHaveBeenCalledTimes(1)
  })
})

describe('createSanitizedParseTelemetryError', () => {
  it('strips untrusted raw error details while preserving safe reason and name', () => {
    const raw = new MimeParseError('MIME parser failed: invalid header From: secret@victim.example', {
      code: 'mime_parse_failed',
    })
    const { error, reason } = createSanitizedParseTelemetryError(raw)
    expect(reason).toBe('mime_parse_failed')
    expect(error.name).toBe('MimeParseError')
    expect(error.message).not.toContain('secret@victim.example')
    expect(error.message).toContain('mime_parse_failed')
  })
})

describe('buildFailedInboundMessage', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES
  })

  it('produces a bounded FailedInboundMessage payload with truncated rawBody and strips NUL bytes', () => {
    process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES = '32'
    const error = new MimeParseError('MIME parser\u0000 exceeded the 200ms limit', {
      code: 'mime_parse_timeout',
      timeoutMs: 200,
    })
    const failed = buildFailedInboundMessage({
      externalMessageId: 'imap:10@alice@example.com',
      externalUid: '10',
      error,
      rawMessage: Buffer.from(`A\u0000${'A'.repeat(100)}`, 'utf-8'),
      channelMetadata: { uid: 10 },
    })
    expect(failed.externalMessageId).toBe('imap:10@alice@example.com')
    expect(failed.externalUid).toBe('10')
    expect(failed.errorClass).toBe('MimeParseError')
    expect(failed.errorMessage).toBe('MIME parser exceeded the 200ms limit')
    expect(failed.reason).toBe('mime_parse_timeout')
    expect(failed.rawBody).not.toContain('\u0000')
    expect(failed.rawBody).toMatch(/…\[truncated\]$/)
    expect(failed.channelMetadata).toEqual({ uid: 10 })
  })
})
