'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import type { ToolCandidate, ToolCandidatesResponse } from './types'

export function useToolCandidates() {
  const scopeVersion = useOrganizationScopeVersion()
  const [state, setState] = React.useState<{ items: ToolCandidate[]; writesEnabled: boolean } | null>(null)
  const [error, setError] = React.useState(false)
  React.useEffect(() => {
    let cancelled = false
    setState(null)
    setError(false)
    apiCall<ToolCandidatesResponse>('/api/elevenlabs/tool-candidates')
      .then((response) => {
        if (cancelled) return
        if (response.ok && response.result) {
          setState({ items: response.result.items, writesEnabled: response.result.writesEnabled })
        } else {
          setError(true)
        }
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => { cancelled = true }
  }, [scopeVersion])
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
      {candidates.items.map((tool) => {
        const isWriteActive = tool.writeActive ?? (tool.mutationAllowed && candidates.writesEnabled)
        return (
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
                <StatusBadge variant={isWriteActive ? 'warning' : 'neutral'}>
                  {isWriteActive
                    ? t('elevenlabs.tools.writesDirectActive', 'Direct — writes active')
                    : t('elevenlabs.tools.writesBlocked', 'Writes blocked (Approval/Deny)')}
                </StatusBadge>
              ) : undefined
            }
            link={
              tool.isMutation ? (
                <Button asChild variant="link" size="sm" className="h-auto p-0 text-xs">
                  <Link href={`/backend/config/ai-assistant/mcp-tools?q=${encodeURIComponent(tool.name)}`}>
                    {t('elevenlabs.tools.configureInMcpTools', 'Configure in MCP Tools')}
                  </Link>
                </Button>
              ) : undefined
            }
          />
        )
      })}
    </div>
  )
}

export default ToolSelector
