import { withBasePath } from '@open-mercato/shared/lib/url/basePath'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { TranslateFn, TranslateParams } from '@open-mercato/shared/lib/i18n/context'
import type { GuidedToursConfigResponse } from '../../data/validators'
import type { EmbeddedRuntimeOptions, GuidedTourRuntimeCleanup } from '../embedded/mount'
import { watchPathname } from '../embedded/route-watch'
import { isFramed } from '../core/framing'
import { prefersReducedMotion } from '../core/reduced-motion'
import { fetchGuidedTours, putTourState } from './api'
import { createTourEngine } from './engine'
import { StandaloneTourHost } from './engine-host'
import { installStandaloneLaunchers } from './launchers'
import { createTourPersistence, type GuardedRunMutation } from './persistence'

export { StandaloneMutationBridge } from './mutation-bridge'

export type StandaloneRuntimeOptions = Partial<EmbeddedRuntimeOptions> & {
  translate?: TranslateFn
  replace?: (url: string) => void
  runMutation: GuardedRunMutation
}

const logger = createLogger('guided_tours').child({ component: 'standalone-runtime' })

function reportRuntimeError(error: unknown): void {
  reportTelemetryError(error, { module: 'guided_tours', code: 'guided_tours.standalone_runtime_error' })
  logger.warn('Guided tours standalone runtime error', { err: error })
}

function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] === undefined ? match : String(params[name]),
  )
}

export const fallbackTranslate: TranslateFn = (key, fallbackOrParams, params) => {
  if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
  return interpolate(key, fallbackOrParams ?? params)
}

export function shouldMountStandalone(config: GuidedToursConfigResponse, framed: boolean): boolean {
  if (!config.enabled || !config.standalone.enabled) return false
  return !(framed && config.embedded.enabled)
}

export function mountStandaloneRuntime(
  config: GuidedToursConfigResponse,
  options: StandaloneRuntimeOptions,
): GuidedTourRuntimeCleanup {
  if (!shouldMountStandalone(config, isFramed())) return () => {}
  const win = window
  const navigate = options.navigate ?? ((path: string) => win.location.assign(withBasePath(path)))
  const replace = options.replace ?? ((url: string) => win.history.replaceState(win.history.state, '', withBasePath(url)))
  const container = win.document.createElement('div')
  container.setAttribute('data-slot', 'guided-tour-standalone-root')
  win.document.body.appendChild(container)
  const root = createRoot(container)
  let disposed = false

  const engine = createTourEngine({
    win,
    anchorTimeoutMs: config.anchorTimeoutMs,
    navigate,
    reducedMotion: prefersReducedMotion,
    onError: reportRuntimeError,
    persistence: createTourPersistence({
      runMutation: options.runMutation,
      putState: putTourState,
      fetchTours: fetchGuidedTours,
      onError: reportRuntimeError,
      steps: (tourId) => {
        const tour = engine.getView().engine.tour
        return tour && tour.id === tourId ? tour.steps : []
      },
    }),
  })

  const stopWatching = watchPathname(win, (pathname) => {
    try {
      engine.handleRouteChange(pathname)
    } catch (error) {
      reportRuntimeError(error)
    }
  })

  const stopLaunchers = installStandaloneLaunchers({
    win,
    loadTours: fetchGuidedTours,
    start: (tour, startOptions) => {
      if (!disposed) engine.start(tour, startOptions)
    },
    isRunning: engine.isRunning,
    replace,
    onError: reportRuntimeError,
  })

  root.render(
    React.createElement(StandaloneTourHost, {
      engine,
      translate: options.translate ?? fallbackTranslate,
      container,
    }),
  )

  return () => {
    if (disposed) return
    disposed = true
    stopLaunchers()
    stopWatching()
    engine.dispose()
    container.remove()
    queueMicrotask(() => root.unmount())
  }
}
