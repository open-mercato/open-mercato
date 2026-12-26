import { withBasePath } from '@open-mercato/shared/lib/url/basePath'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadGuidedTourRegistries } from '@open-mercato/shared/lib/guided-tours/registry-loader'
import type { TourAnchorDefinition } from '@open-mercato/shared/lib/guided-tours/registry'
import type { GuidedToursConfigResponse } from '../../data/validators'
import { buildErrorMessage, type InboundMessage } from '../../lib/protocol'
import type { TourPopoverLabels } from '../core/popover'
import { prefersReducedMotion } from '../core/reduced-motion'
import { createEmbeddedChannel } from './channel'
import { createEmbeddedRouter, type EmbeddedRouter } from './router'
import { watchPathname } from './route-watch'
import { EmbeddedTourHost, createHighlightStore } from './host'

export type GuidedTourRuntimeCleanup = () => void

export type EmbeddedRuntimeOptions = {
  labels: TourPopoverLabels
  navigate?: (path: string) => void
}

const logger = createLogger('guided_tours').child({ component: 'embedded-runtime' })

function reportRuntimeError(error: unknown): void {
  reportTelemetryError(error, { module: 'guided_tours', code: 'guided_tours.embedded_runtime_error' })
  logger.warn('Guided tours embedded runtime error', { err: error })
}

async function loadAnchorRegistry(): Promise<Map<string, TourAnchorDefinition>> {
  const { tourAnchorEntries } = await loadGuidedTourRegistries()
  const registry = new Map<string, TourAnchorDefinition>()
  for (const entry of tourAnchorEntries) {
    for (const anchor of entry.anchors) registry.set(anchor.id, anchor)
  }
  return registry
}

export function mountEmbeddedRuntime(
  config: GuidedToursConfigResponse,
  options: EmbeddedRuntimeOptions,
): GuidedTourRuntimeCleanup {
  const win = window
  const navigate = options.navigate ?? ((path: string) => win.location.assign(withBasePath(path)))
  const store = createHighlightStore()
  const container = win.document.createElement('div')
  container.setAttribute('data-slot', 'guided-tour-embedded-root')
  win.document.body.appendChild(container)
  const root = createRoot(container)
  let router: EmbeddedRouter | null = null
  let disposed = false

  const channel = createEmbeddedChannel({
    win,
    allowedOrigins: config.embedded.allowedOrigins,
    logger,
    onMessage: (message) => dispatch(message),
  })

  const routerReady: Promise<EmbeddedRouter | null> = loadAnchorRegistry()
    .then((registry) => {
      if (disposed) return null
      router = createEmbeddedRouter({
        win,
        registry,
        navAllowlist: config.embedded.navAllowlist,
        anchorTimeoutMs: config.anchorTimeoutMs,
        moduleVersion: config.moduleVersion,
        send: channel.send,
        navigate,
        render: store.set,
        reducedMotion: prefersReducedMotion,
        onError: reportRuntimeError,
      })
      return router
    })
    .catch((error: unknown) => {
      reportRuntimeError(error)
      return null
    })

  function dispatch(message: InboundMessage) {
    void routerReady.then((ready) => {
      if (disposed) return
      if (!ready) {
        channel.send(buildErrorMessage('not_ready', message.id))
        return
      }
      try {
        ready.handle(message)
      } catch (error) {
        reportRuntimeError(error)
      }
    })
  }

  const stopWatching = watchPathname(win, (pathname) => {
    try {
      router?.handleRouteChange(pathname)
    } catch (error) {
      reportRuntimeError(error)
    }
  })

  root.render(
    React.createElement(EmbeddedTourHost, {
      store,
      labels: options.labels,
      container,
      onDismiss: () => router?.dismiss(),
    }),
  )

  return () => {
    if (disposed) return
    disposed = true
    stopWatching()
    channel.dispose()
    router?.dispose()
    router = null
    store.set(null)
    container.remove()
    queueMicrotask(() => root.unmount())
  }
}
