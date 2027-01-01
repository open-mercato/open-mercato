import { stripBasePath } from '@open-mercato/shared/lib/url/basePath'
import type { TourAnchorDefinition } from '@open-mercato/shared/lib/guided-tours/registry'
import {
  buildErrorMessage,
  buildOutboundMessage,
  type BlockMode,
  type InboundMessage,
  type InboundPayloads,
  type OutboundMessage,
  type ProtocolParams,
} from '../../lib/protocol'
import { resolveAnchor, scrollAnchorIntoView } from '../core/resolver'
import { trackElementRect } from '../core/tracker'
import type { TourHighlightState } from '../core/runtime-host'
import {
  anchorMatchesPath,
  anchorsForPath,
  collectRoutePatterns,
  resolveAllowedNavigation,
  resolveRoutePattern,
  sanitizeParams,
} from './routes'

export const BLOCKING_SAFETY_TIMEOUT_MS = 60_000

export type EmbeddedRouterOptions = {
  win: Window
  registry: Map<string, TourAnchorDefinition>
  navAllowlist: string[]
  anchorTimeoutMs: number
  moduleVersion: string
  send: (message: OutboundMessage) => void
  navigate: (path: string) => void
  render: (highlight: TourHighlightState | null) => void
  reducedMotion: () => boolean
  onError: (error: unknown) => void
}

export type EmbeddedRouter = {
  handle: (message: InboundMessage) => void
  handleRouteChange: (pathname: string) => void
  dismiss: () => void
  dispose: () => void
}

type HighlightRequest = InboundPayloads['tour.highlight']

type ActiveHighlight = {
  request: HighlightRequest
  definition: TourAnchorDefinition
  params: ProtocolParams
  controller: AbortController
  resolved: boolean
  teardown: Array<() => void>
}

export function createEmbeddedRouter(options: EmbeddedRouterOptions): EmbeddedRouter {
  const { win, registry, send, render } = options
  const routePatterns = collectRoutePatterns(registry, options.navAllowlist)
  let active: ActiveHighlight | null = null
  let blockMode: BlockMode = 'none'
  let lastState: TourHighlightState | null = null
  let blockingTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const currentPath = () => stripBasePath(win.location.pathname)
  const currentRoute = () => resolveRoutePattern(routePatterns, currentPath())

  const paint = (state: TourHighlightState | null) => {
    lastState = state
    render(state)
  }

  const stopBlockingTimer = () => {
    if (blockingTimer !== null) clearTimeout(blockingTimer)
    blockingTimer = null
  }

  const armBlockingTimer = () => {
    stopBlockingTimer()
    if (blockMode !== 'all' || disposed) return
    blockingTimer = setTimeout(() => {
      blockingTimer = null
      setBlockMode('none')
      send(buildErrorMessage('blocking_timeout'))
    }, BLOCKING_SAFETY_TIMEOUT_MS)
  }

  function setBlockMode(mode: BlockMode) {
    blockMode = mode
    if (lastState) paint({ ...lastState, block: mode })
    armBlockingTimer()
  }

  const teardownActive = () => {
    if (!active) return
    active.controller.abort()
    for (const dispose of active.teardown.splice(0)) dispose()
    active = null
  }

  const clearHighlight = () => {
    teardownActive()
    if (lastState) paint(null)
  }

  const attach = (highlight: ActiveHighlight, element: HTMLElement) => {
    const { request, definition } = highlight
    highlight.resolved = true
    scrollAnchorIntoView(element, { reducedMotion: options.reducedMotion() })
    highlight.teardown.push(
      trackElementRect(element, (rect) => {
        if (active !== highlight) return
        paint({
          anchor: definition.id,
          params: highlight.params,
          rect,
          title: request.title,
          body: request.body,
          placement: request.placement ?? 'auto',
          block: blockMode,
          variant: request.variant ?? 'spotlight',
        })
      }),
    )
    if (request.advanceOn === 'click') {
      const onClick = () => {
        setTimeout(() => {
          send(buildOutboundMessage('tour.anchorClicked', { anchor: definition.id, params: highlight.params }))
        }, 0)
      }
      element.addEventListener('click', onClick)
      highlight.teardown.push(() => element.removeEventListener('click', onClick))
    }
  }

  const resolveHighlight = async (highlight: ActiveHighlight, replyTo: string | null) => {
    const result = await resolveAnchor({
      anchor: highlight.definition.id,
      params: highlight.params,
      timeoutMs: options.anchorTimeoutMs,
      signal: highlight.controller.signal,
    })
    if (disposed || active !== highlight || highlight.controller.signal.aborted) return
    const anchor = highlight.definition.id
    if (result.status === 'missing') {
      clearHighlight()
      if (replyTo !== null) {
        send(buildOutboundMessage('tour.anchorMissing', { anchor, params: highlight.params, route: currentRoute() }, replyTo))
      }
      return
    }
    attach(highlight, result.element)
    if (replyTo !== null) send(buildOutboundMessage('tour.highlighted', { anchor, params: highlight.params }, replyTo))
  }

  const startHighlight = (request: HighlightRequest, definition: TourAnchorDefinition, replyTo: string | null) => {
    teardownActive()
    const highlight: ActiveHighlight = {
      request,
      definition,
      params: sanitizeParams(definition, request.params),
      controller: new AbortController(),
      resolved: false,
      teardown: [],
    }
    active = highlight
    resolveHighlight(highlight, replyTo).catch(options.onError)
  }

  const handleHighlight = (request: HighlightRequest, id: string) => {
    const definition = registry.get(request.anchor)
    if (!definition) {
      send(buildErrorMessage('unknown_anchor', id))
      return
    }
    clearHighlight()
    setBlockMode(request.block ?? 'none')
    startHighlight(request, definition, id)
  }

  const handle = (message: InboundMessage) => {
    if (disposed) return
    armBlockingTimer()
    switch (message.type) {
      case 'tour.hello':
        clearHighlight()
        setBlockMode('none')
        send(
          buildOutboundMessage(
            'tour.ready',
            { moduleVersion: options.moduleVersion, route: currentRoute(), anchors: anchorsForPath(registry, currentPath()) },
            message.id,
          ),
        )
        return
      case 'tour.highlight':
        handleHighlight(message.payload, message.id)
        return
      case 'tour.clear':
        clearHighlight()
        setBlockMode('none')
        send(buildOutboundMessage('tour.cleared', {}, message.id))
        return
      case 'tour.navigate': {
        const path = resolveAllowedNavigation(message.payload.route, message.payload.params, options.navAllowlist)
        if (path === null) {
          send(buildErrorMessage('route_not_allowed', message.id))
          return
        }
        options.navigate(path)
        return
      }
      case 'tour.setBlocking':
        setBlockMode(message.payload.block)
        send(buildOutboundMessage('tour.blockingChanged', {}, message.id))
        return
      case 'tour.ping':
        send(buildOutboundMessage('tour.pong', {}, message.id))
        return
    }
  }

  const handleRouteChange = (pathname: string) => {
    if (disposed) return
    send(buildOutboundMessage('tour.routeChanged', { route: resolveRoutePattern(routePatterns, pathname), path: pathname }))
    const current = active
    if (!current) return
    if (!anchorMatchesPath(current.definition, pathname)) {
      clearHighlight()
      return
    }
    if (!current.resolved) return
    startHighlight(current.request, current.definition, null)
  }

  const dismiss = () => {
    if (disposed || !active) return
    const anchor = active.definition.id
    clearHighlight()
    setBlockMode('none')
    send(buildOutboundMessage('tour.dismissed', { anchor }))
  }

  return {
    handle,
    handleRouteChange,
    dismiss,
    dispose: () => {
      if (disposed) return
      clearHighlight()
      stopBlockingTimer()
      disposed = true
    },
  }
}
