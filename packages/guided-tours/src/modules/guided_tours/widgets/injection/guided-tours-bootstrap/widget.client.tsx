"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  guidedToursConfigResponseSchema,
  type GuidedToursConfigResponse,
} from '../../../data/validators'
import type { EmbeddedRuntimeOptions, GuidedTourRuntimeCleanup } from '../../../runtime/embedded/mount'
import type { StandaloneRuntimeOptions } from '../../../runtime/standalone/mount'
import type { StandaloneMutationBridgeProps } from '../../../runtime/standalone/mutation-bridge'
import type { GuardedRunMutation } from '../../../runtime/standalone/persistence'
import { createDeferredRunMutation, type DeferredRunMutation } from '../../../runtime/standalone/deferred-mutation'
import { isFramed } from '../../../runtime/core/framing'

export const GUIDED_TOURS_CONFIG_PATH = '/api/guided_tours/config'

export type GuidedTourDriver = 'embedded' | 'standalone'

const logger = createLogger('guided_tours').child({ component: 'bootstrap-widget' })

let configPromise: { scopeVersion: number; promise: Promise<GuidedToursConfigResponse | null> } | null = null

async function requestConfig(): Promise<GuidedToursConfigResponse | null> {
  const call = await apiCall<unknown>(GUIDED_TOURS_CONFIG_PATH, { cache: 'no-store' })
  if (!call.ok) return null
  const parsed = guidedToursConfigResponseSchema.safeParse(call.result)
  if (!parsed.success) throw new Error('[internal] Invalid guided tours config response')
  return parsed.data
}

export function loadGuidedToursConfig(): Promise<GuidedToursConfigResponse | null> {
  const scopeVersion = getCurrentOrganizationScopeVersion()
  if (configPromise?.scopeVersion === scopeVersion) return configPromise.promise
  const promise = requestConfig().then((config) => (
    getCurrentOrganizationScopeVersion() === scopeVersion ? config : null
  )).catch((error: unknown) => {
    if (getCurrentOrganizationScopeVersion() !== scopeVersion) return null
    if (configPromise?.promise === promise) configPromise = null
    throw error
  })
  configPromise = { scopeVersion, promise }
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

type MutationBridgeComponent = React.ComponentType<StandaloneMutationBridgeProps>

type MountedDriver = {
  cleanup: GuidedTourRuntimeCleanup
  bridge: MutationBridgeComponent | null
}

async function mountDriver(
  driver: GuidedTourDriver,
  config: GuidedToursConfigResponse,
  embeddedOptions: EmbeddedRuntimeOptions,
  standaloneOptions: StandaloneRuntimeOptions,
): Promise<MountedDriver> {
  if (driver === 'embedded') {
    const runtime = await import('../../../runtime/embedded/mount')
    return { cleanup: runtime.mountEmbeddedRuntime(config, embeddedOptions), bridge: null }
  }
  const runtime = await import('../../../runtime/standalone/mount')
  const bridge = typeof runtime.StandaloneMutationBridge === 'function' ? runtime.StandaloneMutationBridge : null
  return { cleanup: runtime.mountStandaloneRuntime(config, standaloneOptions), bridge }
}

export default function GuidedToursBootstrapWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const scopeVersion = useOrganizationScopeVersion()
  const router = useRouter()
  const t = useOptionalT()
  const routerRef = React.useRef(router)
  routerRef.current = router
  const closeLabel = t ? t('guided_tours.popover.close', 'Close') : 'Close'
  const closeLabelRef = React.useRef(closeLabel)
  closeLabelRef.current = closeLabel
  const translateRef = React.useRef(t)
  translateRef.current = t
  const deferredRunMutationRef = React.useRef<DeferredRunMutation | null>(null)
  if (!deferredRunMutationRef.current) deferredRunMutationRef.current = createDeferredRunMutation()
  const [MutationBridge, setMutationBridge] = React.useState<MutationBridgeComponent | null>(null)
  const onBridgeReady = React.useCallback((runMutation: GuardedRunMutation | null) => {
    deferredRunMutationRef.current?.provide(runMutation)
  }, [])

  React.useEffect(() => {
    let disposed = false
    let cleanup: GuidedTourRuntimeCleanup | null = null
    setMutationBridge(null)

    const start = async () => {
      try {
        const config = await loadGuidedToursConfig()
        if (disposed || !config) return
        const driver = resolveGuidedTourDriver(config, isFramed())
        if (!driver) return
        const labels = { close: closeLabelRef.current }
        const deferredRunMutation = deferredRunMutationRef.current ?? createDeferredRunMutation()
        const navigate = (path: string) => routerRef.current.push(path)
        const mounted = await mountDriver(
          driver,
          config,
          { labels, navigate },
          {
            labels,
            navigate,
            replace: (url) => routerRef.current.replace(url),
            translate: (key, fallbackOrParams, params) => {
              const translate = translateRef.current
              if (translate) return translate(key, fallbackOrParams, params)
              return typeof fallbackOrParams === 'string' ? fallbackOrParams : key
            },
            runMutation: deferredRunMutation.run,
          },
        )
        if (disposed) {
          mounted.cleanup()
          return
        }
        cleanup = mounted.cleanup
        if (mounted.bridge) setMutationBridge(() => mounted.bridge)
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
  }, [scopeVersion])

  if (!MutationBridge || !t) return null
  return <MutationBridge onReady={onBridgeReady} />
}
