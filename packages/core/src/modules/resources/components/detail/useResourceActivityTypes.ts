"use client"

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import * as React from 'react'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { DictionaryOptionsUnavailableError } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import {
  createResourceDictionaryEntry,
  loadResourceDictionary,
  type DictionaryEntryOption,
} from './dictionaries'


type Translate = (key: string, fallback?: string) => string

type ActivityTypeInput = { value: string; label?: string; color?: string | null; icon?: string | null }

export type ResourceActivityTypes = {
  dictionariesEnabled: boolean | null
  activityDictionaryId: string | null
  activityTypeEntries: DictionaryEntryOption[]
  loadActivityOptions: () => Promise<DictionaryEntryOption[]>
  createActivityOption?: (input: ActivityTypeInput) => Promise<DictionaryEntryOption>
}

export function useResourceActivityTypes(t: Translate): ResourceActivityTypes {
  const dictionariesEnabled = useModuleEnabled('dictionaries')
  const [activityDictionaryId, setActivityDictionaryId] = React.useState<string | null>(null)
  const [activityTypeEntries, setActivityTypeEntries] = React.useState<DictionaryEntryOption[]>([])

  const loadActivityOptions = React.useCallback(async () => {
    if (dictionariesEnabled === false) {
      throw new DictionaryOptionsUnavailableError(
        t(
          'resources.resources.detail.activities.dictionary.unavailable',
          'Activity types are unavailable because the dictionaries module is disabled.',
        ),
      )
    }
    if (dictionariesEnabled !== true) return []
    const { dictionary, entries } = await loadResourceDictionary('activityTypes')
    setActivityDictionaryId(dictionary?.id ?? null)
    setActivityTypeEntries(entries)
    return entries
  }, [dictionariesEnabled, t])

  const createActivityOption = React.useCallback(
    async (input: ActivityTypeInput) => {
      const entry = await createResourceDictionaryEntry('activityTypes', input)
      if (!entry) {
        throw new Error(t('resources.resources.detail.activities.dictionary.errorSave', 'Failed to save option'))
      }
      return entry
    },
    [t],
  )

  React.useEffect(() => {
    if (dictionariesEnabled !== true) {
      setActivityDictionaryId(null)
      setActivityTypeEntries([])
      return
    }
    void loadActivityOptions().catch((error) => {
      reportTelemetryError(error, { module: 'resources', code: 'resources.activity_types_load_failed' })
    })
  }, [dictionariesEnabled, loadActivityOptions])

  return {
    dictionariesEnabled,
    activityDictionaryId,
    activityTypeEntries,
    loadActivityOptions,
    createActivityOption: dictionariesEnabled === true ? createActivityOption : undefined,
  }
}
