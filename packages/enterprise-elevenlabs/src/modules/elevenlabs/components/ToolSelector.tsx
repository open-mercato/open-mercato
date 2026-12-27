'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import type { ToolCandidate, ToolCandidatesResponse } from './types'

export function useToolCandidates() {
  const [state, setState] = React.useState<{ items: ToolCandidate[]; writesEnabled: boolean } | null>(null)
  const [error, setError] = React.useState(false)
  React.useEffect(() => {
    let cancelled = false
    apiCall<ToolCandidatesResponse>('/api/elevenlabs/tool-candidates').then((response) => {
      if (cancelled) return
      if (response.ok && response.result) setState({ items: response.result.items, writesEnabled: response.result.writesEnabled })
      else setError(true)
    })
    return () => { cancelled = true }
  }, [])
  return { candidates: state, error }
}

type Props = {
  value: string[]
  onChange: (next: string[]) => void
  disabled?: boolean
}

/** Checkbox list over the ai-assistant `external-runtime` tools. */
export function ToolSelector({ value, onChange, disabled }: Props) {
  const t = useT()
  const { candidates, error } = useToolCandidates()
  const selected = React.useMemo(() => new Set(value), [value])

  if (error) return <ErrorMessage label={t('elevenlabs.tools.loadFailed', 'Could not load available tools.')} />
  if (!candidates) return <LoadingMessage label={t('elevenlabs.tools.loading', 'Loading tools…')} />
  if (candidates.items.length === 0) {
    return (
      <Alert status="information">
        <AlertDescription>{t('elevenlabs.tools.none', 'No tools are exposed to external runtimes yet.')}</AlertDescription>
      </Alert>
    )
  }

  const known = new Set(candidates.items.map((item) => item.name))
  const missing = value.filter((name) => !known.has(name))

  const toggle = (name: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(name)
    else next.delete(name)
    onChange([...next].sort((left, right) => left.localeCompare(right)))
  }

  return (
    <div className="space-y-3">
      {missing.length > 0 ? (
        <Alert status="warning">
          <AlertDescription>
            {t('elevenlabs.tools.missing', 'These tools are no longer available: {tools}', { tools: missing.join(', ') })}
          </AlertDescription>
        </Alert>
      ) : null}
      {candidates.items.map((tool) => (
        <CheckboxField
          key={tool.name}
          checked={selected.has(tool.name)}
          disabled={disabled}
          onCheckedChange={(checked) => toggle(tool.name, checked === true)}
          label={tool.displayName}
          sublabel={tool.name}
          description={tool.description}
          badge={
            tool.isMutation ? (
              <StatusBadge variant={tool.mutationAllowed && candidates.writesEnabled ? 'warning' : 'neutral'}>
                {tool.mutationAllowed && candidates.writesEnabled
                  ? t('elevenlabs.tools.writes', 'Writes data')
                  : t('elevenlabs.tools.writesInactive', 'Writes inactive')}
              </StatusBadge>
            ) : undefined
          }
        />
      ))}
    </div>
  )
}

export default ToolSelector
