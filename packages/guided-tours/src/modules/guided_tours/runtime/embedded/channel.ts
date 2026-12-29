import {
  buildErrorMessage,
  isProtocolMessage,
  parseInboundMessage,
  type InboundMessage,
  type OutboundMessage,
} from '../../lib/protocol'

export type ChannelLogger = {
  warn: (msg: string, fields?: Record<string, unknown>) => void
}

export type EmbeddedChannelOptions = {
  win: Window
  allowedOrigins: string[]
  onMessage: (message: InboundMessage) => void
  logger: ChannelLogger
}

export type EmbeddedChannel = {
  send: (message: OutboundMessage) => void
  boundOrigin: () => string | null
  dispose: () => void
}

export function createEmbeddedChannel(options: EmbeddedChannelOptions): EmbeddedChannel {
  const { win, onMessage, logger } = options
  const allowed = new Set(options.allowedOrigins)
  const warnedOrigins = new Set<string>()
  let bound: string | null = null
  let disposed = false

  const warnForeignOrigin = (origin: string) => {
    if (warnedOrigins.has(origin)) return
    warnedOrigins.add(origin)
    logger.warn('Ignoring guided tour message from a non-allowlisted origin', { origin })
  }

  const post = (message: OutboundMessage) => {
    if (disposed || bound === null) return
    win.parent.postMessage(message, bound)
  }

  const handleEvent = (event: MessageEvent) => {
    if (disposed || !isProtocolMessage(event.data)) return
    if (!allowed.has(event.origin)) {
      warnForeignOrigin(event.origin)
      return
    }
    if (event.source !== win.parent) return
    if (bound !== null && event.origin !== bound) return
    const parsed = parseInboundMessage(event.data)
    if (bound === null) {
      if (!parsed.ok || parsed.message.type !== 'tour.hello') return
      bound = event.origin
      onMessage(parsed.message)
      return
    }
    if (!parsed.ok) {
      if (parsed.error) post(buildErrorMessage(parsed.error.code, parsed.error.replyTo))
      return
    }
    onMessage(parsed.message)
  }

  win.addEventListener('message', handleEvent)

  return {
    send: post,
    boundOrigin: () => bound,
    dispose: () => {
      if (disposed) return
      disposed = true
      win.removeEventListener('message', handleEvent)
    },
  }
}
