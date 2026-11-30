"use client"

import { AI_ASSISTANT_MODULE_ID, AI_ASSISTANT_VIEW_FEATURE } from '@open-mercato/shared/lib/ai/availability'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '../backend/BackendChromeProvider'
import { useModuleEnabled } from '../backend/modules/useModuleEnabled'

export { AI_ASSISTANT_MODULE_ID, AI_ASSISTANT_VIEW_FEATURE } from '@open-mercato/shared/lib/ai/availability'

export function useAiAssistantAvailable(): boolean {
  const { payload } = useBackendChrome()
  const enabled = useModuleEnabled(AI_ASSISTANT_MODULE_ID)
  return enabled !== false && hasFeature(payload?.grantedFeatures, AI_ASSISTANT_VIEW_FEATURE)
}
