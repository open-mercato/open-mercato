"use client"

import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '../backend/BackendChromeProvider'
import { useModuleEnabled } from '../backend/modules/useModuleEnabled'

export const AI_ASSISTANT_MODULE_ID = 'ai_assistant'
export const AI_ASSISTANT_VIEW_FEATURE = 'ai_assistant.view'

export function useAiAssistantAvailable(): boolean {
  const { payload } = useBackendChrome()
  const enabled = useModuleEnabled(AI_ASSISTANT_MODULE_ID)
  return enabled !== false && hasFeature(payload?.grantedFeatures, AI_ASSISTANT_VIEW_FEATURE)
}
