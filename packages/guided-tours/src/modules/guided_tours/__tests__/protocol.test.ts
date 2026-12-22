import {
  GUIDED_TOUR_PROTOCOL,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_ERROR_MESSAGES,
  buildErrorMessage,
  buildOutboundMessage,
  outboundMessageSchema,
  outboundPayloadSchemas,
  parseInboundMessage,
  type OutboundPayloads,
  type OutboundType,
} from '@open-mercato/guided-tours/protocol'

const anchor = 'planner.schedule.slot'

const validOutbound: { [K in OutboundType]: OutboundPayloads[K] } = {
  'tour.ready': { moduleVersion: '0.11.0', route: '/backend/planner/:id', anchors: [anchor] },
  'tour.highlighted': { anchor, params: { weekday: 1, time: '10:00' } },
  'tour.anchorMissing': { anchor, params: {}, route: '/backend/planner' },
  'tour.anchorClicked': { anchor, params: { weekday: 1 } },
  'tour.routeChanged': { route: '/backend/planner/:id', path: '/backend/planner/abc' },
  'tour.dismissed': { anchor },
  'tour.cleared': {},
  'tour.blockingChanged': {},
  'tour.pong': {},
  'tour.error': { code: 'not_ready', message: PROTOCOL_ERROR_MESSAGES.not_ready },
}

function envelope(type: string, payload: unknown, overrides: Record<string, unknown> = {}) {
  return { protocol: GUIDED_TOUR_PROTOCOL, v: 1, id: 'msg-1', type, payload, ...overrides }
}

function buildUnchecked(type: OutboundType, payload: unknown): void {
  buildOutboundMessage(type, payload as OutboundPayloads[typeof type])
}

describe('om-guided-tour v1 outbound contract (GT-E4)', () => {
  it('covers every outbound type with a builder fixture', () => {
    expect(Object.keys(validOutbound).sort()).toEqual(Object.keys(outboundPayloadSchemas).sort())
  })

  it.each(Object.keys(validOutbound) as OutboundType[])('builds %s that passes the strict schema', (type) => {
    const message = buildOutboundMessage(type, validOutbound[type], 'host-1')
    expect(message.protocol).toBe(GUIDED_TOUR_PROTOCOL)
    expect(message.v).toBe(1)
    expect(message.replyTo).toBe('host-1')
    expect(message.id.length).toBeGreaterThan(0)
    expect(outboundMessageSchema.safeParse(message).success).toBe(true)
  })

  it.each(Object.keys(validOutbound) as OutboundType[])('rejects extra payload keys on %s', (type) => {
    expect(() => buildUnchecked(type, { ...validOutbound[type], leaked: 'x' })).toThrow('[internal]')
  })

  it('rejects extra envelope keys', () => {
    const message = { ...buildOutboundMessage('tour.pong', {}), extra: true }
    expect(outboundMessageSchema.safeParse(message).success).toBe(false)
  })

  it('rejects params with object values or long strings', () => {
    expect(() => buildUnchecked('tour.highlighted', { anchor, params: { nested: { a: 1 } } })).toThrow('[internal]')
    expect(() => buildUnchecked('tour.highlighted', { anchor, params: { value: 'x'.repeat(65) } })).toThrow('[internal]')
    expect(() => buildUnchecked('tour.anchorClicked', { anchor, params: { list: [1, 2] } })).toThrow('[internal]')
    expect(() => buildUnchecked('tour.highlighted', { anchor, params: { value: 'x'.repeat(64) } })).not.toThrow()
  })

  it('requires path to be a pathname without query or hash', () => {
    expect(() => buildUnchecked('tour.routeChanged', { route: '/backend', path: '/backend?q=jan' })).toThrow('[internal]')
    expect(() => buildUnchecked('tour.routeChanged', { route: '/backend', path: '/backend#section' })).toThrow('[internal]')
    expect(() => buildUnchecked('tour.routeChanged', { route: '/backend', path: 'backend' })).toThrow('[internal]')
  })

  it('builds errors with the fixed message for every code and never echoes input', () => {
    for (const code of PROTOCOL_ERROR_CODES) {
      const message = buildErrorMessage(code, 'host-7')
      expect(message.payload).toEqual({ code, message: PROTOCOL_ERROR_MESSAGES[code], replyTo: 'host-7' })
    }
    expect(() => buildUnchecked('tour.error', { code: 'unsupported', message: 'secret@example.com' })).toThrow('[internal]')
  })
})

describe('om-guided-tour v1 inbound parsing', () => {
  it('ignores non-protocol data', () => {
    expect(parseInboundMessage('hello')).toEqual({ ok: false, error: null })
    expect(parseInboundMessage({ type: 'tour.hello' })).toEqual({ ok: false, error: null })
  })

  it('parses a valid highlight', () => {
    const result = parseInboundMessage(
      envelope('tour.highlight', { anchor, params: { weekday: 1 }, title: 'Slot', block: 'outside', advanceOn: 'click' }),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.message.type).toBe('tour.highlight')
  })

  it('reports unsupported for unknown types', () => {
    expect(parseInboundMessage(envelope('tour.explode', {}))).toEqual({
      ok: false,
      error: { code: 'unsupported', replyTo: 'msg-1' },
    })
  })

  it('reports unsupported for a wrong protocol version', () => {
    expect(parseInboundMessage(envelope('tour.ping', {}, { v: 2 }))).toEqual({
      ok: false,
      error: { code: 'unsupported', replyTo: 'msg-1' },
    })
  })

  it('reports invalid_payload for schema violations', () => {
    const cases: Array<[string, unknown]> = [
      ['tour.highlight', { anchor, extra: true }],
      ['tour.highlight', { anchor, title: 'x'.repeat(121) }],
      ['tour.highlight', { anchor, body: 'x'.repeat(1001) }],
      ['tour.highlight', { anchor, params: { deep: { a: 1 } } }],
      ['tour.hello', {}],
      ['tour.setBlocking', { block: 'everything' }],
      ['tour.navigate', { route: 'https://evil.example/' }],
      ['tour.clear', { now: true }],
    ]
    for (const [type, payload] of cases) {
      expect(parseInboundMessage(envelope(type, payload))).toEqual({
        ok: false,
        error: { code: 'invalid_payload', replyTo: 'msg-1' },
      })
    }
  })

  it('reports invalid_payload for a malformed envelope without a usable id', () => {
    expect(parseInboundMessage(envelope('tour.ping', {}, { id: '' }))).toEqual({
      ok: false,
      error: { code: 'invalid_payload' },
    })
  })
})
