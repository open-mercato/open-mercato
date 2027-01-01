"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AccessScopeVisibilityPreset } from '../lib/visibility'

export function usePresetLabel(): (preset: AccessScopeVisibilityPreset) => string {
  const t = useT()
  return React.useCallback((preset: AccessScopeVisibilityPreset) => {
    switch (preset) {
      case 'open':
        return t('access_scopes.visibility.presets.open', 'All records')
      case 'own':
        return t('access_scopes.visibility.presets.own', 'Own only')
      case 'own_team':
        return t('access_scopes.visibility.presets.ownTeam', 'Own + team')
      case 'own_subordinates':
        return t('access_scopes.visibility.presets.ownSubordinates', 'Own + subordinates')
      case 'own_team_subordinates':
        return t('access_scopes.visibility.presets.ownTeamSubordinates', 'Own + team + subordinates')
    }
  }, [t])
}

export function useEntityLabel(): (entityId: string) => string {
  const t = useT()
  return React.useCallback((entityId: string) => {
    const key = `access_scopes.visibility.entities.${entityId.replace(':', '.')}`
    return t(key, entityId)
  }, [t])
}
