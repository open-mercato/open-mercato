/**
 * @jest-environment jsdom
 */
import { createEmbeddedChannel, type EmbeddedChannel } from '../runtime/embedded/channel'
import { buildOutboundMessage, type InboundMessage } from '../lib/protocol'

const HOST = 'https://demo.example.com'
const OTHER_ALLOWED = 'https://other.example.com'

function envelope(type: string, payload: unknown, id = 'm-1') {
  return { protocol: 'om-guided-tour', v: 1, id, type, payload }
}

function deliver(data: unknown, origin: string, source: MessageEventSource | null = window.parent) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }))
}

describe('embedded channel', () => {
  let channel: EmbeddedChannel
  let received: InboundMessage[]
  let warn: jest.Mock
  let postMessage: jest.SpyInstance

  beforeEach(() => {
    received = []
    warn = jest.fn()
    postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined)
    channel = createEmbeddedChannel({
      win: window,
      allowedOrigins: [HOST, OTHER_ALLOWED],
      logger: { warn },
      onMessage: (message) => received.push(message),
    })
  })

  afterEach(() => {
    channel.dispose()
    postMessage.mockRestore()
    document.body.innerHTML = ''
  })

  it('drops everything except tour.hello before the handshake', () => {
    deliver(envelope('tour.ping', {}), HOST)
    deliver(envelope('tour.bogus', {}), HOST)
    expect(received).toHaveLength(0)
    expect(channel.boundOrigin()).toBeNull()
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('binds the origin on a valid hello from an allowed origin and parent source', () => {
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST)
    expect(channel.boundOrigin()).toBe(HOST)
    expect(received.map((message) => message.type)).toEqual(['tour.hello'])
  })

  it('ignores a hello from a disallowed origin and warns once per origin with the origin only', () => {
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), 'https://evil.example')
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), 'https://evil.example')
    expect(channel.boundOrigin()).toBeNull()
    expect(received).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toEqual({ origin: 'https://evil.example' })
  })

  it('ignores a hello whose source is not the parent window', () => {
    const frame = document.createElement('iframe')
    document.body.appendChild(frame)
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST, frame.contentWindow)
    expect(channel.boundOrigin()).toBeNull()
    expect(received).toHaveLength(0)
  })

  it('sends with the bound origin as targetOrigin, never "*"', () => {
    channel.send(buildOutboundMessage('tour.pong', {}))
    expect(postMessage).not.toHaveBeenCalled()
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST)
    channel.send(buildOutboundMessage('tour.pong', {}))
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage.mock.calls[0][1]).toBe(HOST)
  })

  it('accepts messages only from the bound origin after the handshake', () => {
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST)
    deliver(envelope('tour.hello', { hostVersion: '2.0.0' }, 'm-2'), OTHER_ALLOWED)
    deliver(envelope('tour.ping', {}, 'm-3'), OTHER_ALLOWED)
    deliver(envelope('tour.ping', {}, 'm-4'), HOST)
    deliver(envelope('tour.hello', { hostVersion: '1.0.1' }, 'm-5'), HOST)
    expect(channel.boundOrigin()).toBe(HOST)
    expect(received.map((message) => message.id)).toEqual(['m-1', 'm-4', 'm-5'])
  })

  it('replies with protocol errors for invalid messages from the bound origin', () => {
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST)
    deliver(envelope('tour.explode', {}, 'm-2'), HOST)
    deliver(envelope('tour.setBlocking', { block: 'nope' }, 'm-3'), HOST)
    const payloads = postMessage.mock.calls.map((call) => call[0].payload)
    expect(payloads).toEqual([
      expect.objectContaining({ code: 'unsupported', replyTo: 'm-2' }),
      expect.objectContaining({ code: 'invalid_payload', replyTo: 'm-3' }),
    ])
    expect(postMessage.mock.calls.every((call) => call[1] === HOST)).toBe(true)
  })

  it('stops listening after dispose', () => {
    channel.dispose()
    deliver(envelope('tour.hello', { hostVersion: '1.0.0' }), HOST)
    expect(received).toHaveLength(0)
  })
})
