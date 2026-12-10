"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  guidedToursConfigResponseSchema,
  type GuidedToursConfigResponse,
} from '../../../data/validators'
import type { EmbeddedRuntimeOptions, GuidedTourRuntimeCleanup } from '../../../runtime/embedded/mount'
import { isFramed } from '../../../runtime/core/framing'

export const GUIDED_TOURS_CONFIG_PATH = '/api/guided_tours/config'

export type GuidedTourDriver = 'embedded' | 'standalone'

const logger = createLogger('guided_tours').child({ component: 'bootstrap-widget' })

let configPromise: Promise<GuidedToursConfigResponse | null> | null = null

async function requestConfig(): Promise<GuidedToursConfigResponse | null> {
  const call = await apiCall<unknown>(GUIDED_TOURS_CONFIG_PATH, { cache: 'no-store' })
  if (!call.ok) return null
  const parsed = guidedToursConfigResponseSchema.safeParse(call.result)
  if (!parsed.success) throw new Error('[internal] Invalid guided tours config response')
  return parsed.data
}

export function loadGuidedToursConfig(): Promise<GuidedToursConfigResponse | null> {
  if (configPromise) return configPromise
  const promise = requestConfig().catch((error: unknown) => {
    if (configPromise === promise) configPromise = null
    throw error
  })
  configPromise = promise
  return promise
}

/** @__internal Test-only hook — forget the memoised config request. */
export function resetGuidedToursConfigForTests(): void {
  configPromise = null
}

export function resolveGuidedTourDriver(
  config: GuidedToursConfigResponse,
  framed: boolean,
): GuidedTourDriver | null {
  if (!config.enabled) return null
  if (framed && config.embedded.enabled) return 'embedded'
  if (config.standalone.enabled) return 'standalone'
  return null
}

async function mountDriver(
  driver: GuidedTourDriver,
  config: GuidedToursConfigResponse,
  embeddedOptions: EmbeddedRuntimeOptions,
): Promise<GuidedTourRuntimeCleanup> {
  if (driver === 'embedded') {
    const runtime = await import('../../../runtime/embedded/mount')
    return runtime.mountEmbeddedRuntime(config, embeddedOptions)
  }
  const runtime = await import('../../../runtime/standalone/mount')
  return runtime.mountStandaloneRuntime(config)
}

export default function GuidedToursBootstrapWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const router = useRouter()
  const t = useOptionalT()
  const routerRef = React.useRef(router)
  routerRef.current = router
  const closeLabel = t ? t('guided_tours.popover.close', 'Close') : 'Close'
  const closeLabelRef = React.useRef(closeLabel)
  closeLabelRef.current = closeLabel

  React.useEffect(() => {
    let disposed = false
    let cleanup: GuidedTourRuntimeCleanup | null = null

    const start = async () => {
      try {
        const config = await loadGuidedToursConfig()
        if (disposed || !config) return
        const driver = resolveGuidedTourDriver(config, isFramed())
        if (!driver) return
        const dispose = await mountDriver(driver, config, {
          labels: { close: closeLabelRef.current },
          navigate: (path) => routerRef.current.push(path),
        })
        if (disposed) {
          dispose()
          return
        }
        cleanup = dispose
      } catch (error) {
        reportTelemetryError(error, { module: 'guided_tours', code: 'guided_tours.bootstrap_failed' })
        logger.warn('Guided tours runtime failed to start; tours stay inactive', { err: error })
      }
    }

    const timer = window.setTimeout(() => {
      void start()
    }, 0)

    return () => {
      disposed = true
      window.clearTimeout(timer)
      if (!cleanup) return
      try {
        cleanup()
      } catch (error) {
        reportTelemetryError(error, { module: 'guided_tours', code: 'guided_tours.runtime_cleanup_failed' })
        logger.warn('Guided tours runtime cleanup failed', { err: error })
      }
      cleanup = null
    }
  }, [])

  return null
}
