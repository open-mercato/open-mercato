'use client'

import { useSyncExternalStore } from 'react'
import {
  getEnabledModuleIds,
  subscribeToInjectionRegistryChanges,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { useBackendChrome } from '../BackendChromeProvider'

function getServerSnapshot(): null {
  return null
}

/** Reports deployment enablement. A null result means the deployment is still unknown. */
export function useModuleEnabled(moduleId: string): boolean | null {
  const { payload } = useBackendChrome()
  const registered = useSyncExternalStore(
    subscribeToInjectionRegistryChanges,
    getEnabledModuleIds,
    getServerSnapshot,
  )
  return registered?.has(moduleId) ?? payload?.enabledModuleIds?.includes(moduleId) ?? null
}
