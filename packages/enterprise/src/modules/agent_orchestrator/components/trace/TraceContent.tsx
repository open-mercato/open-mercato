"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export function hasSummary(value: unknown): boolean {
  if (value == null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0
  return true
}

function formatSummary(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** Object/array summaries get the copy-affordance JSON view; strings keep the raw pre. */
export function SummaryDisplay({ value }: { value: unknown }) {
  if (value != null && typeof value === 'object') {
    return <JsonDisplay data={value} />
  }
  return <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1 text-xs">{formatSummary(value)}</pre>
}

/**
 * On-demand loader for a full offloaded trace artifact (F1). When the row
 * carries an artifact key, the inline view is a redacted preview; this fetches
 * and renders the full decrypted payload through the secured artifact endpoint.
 * Renders nothing when there is no key (the payload was stored inline).
 */
export function ArtifactExpander({
  runId,
  artifactKey,
  kind,
}: {
  runId: string
  artifactKey: string | null
  kind: 'output' | 'tool_request' | 'tool_response'
}) {
  const t = useT()
  const [full, setFull] = React.useState<unknown>(undefined)
  const [isLoading, setIsLoading] = React.useState(false)

  if (!artifactKey) return null

  const loadFull = async () => {
    setIsLoading(true)
    const call = await apiCall<{ payload: unknown }>(
      `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/artifact?key=${encodeURIComponent(artifactKey)}&kind=${kind}`,
      undefined,
      { fallback: { payload: undefined } },
    )
    setIsLoading(false)
    if (!call.ok) {
      flash(t('agent_orchestrator.traces.detail.artifactError'), 'error')
      return
    }
    setFull(call.result?.payload ?? null)
  }

  if (full !== undefined) {
    return (
      <div className="space-y-1">
        <JsonDisplay data={full} />
        <Button type="button" variant="outline" size="sm" onClick={() => setFull(undefined)}>
          {t('agent_orchestrator.traces.detail.collapseArtifact')}
        </Button>
      </div>
    )
  }

  return (
    <Button type="button" variant="outline" size="sm" className="mt-1" onClick={loadFull} disabled={isLoading}>
      {isLoading
        ? t('agent_orchestrator.traces.detail.artifactLoading')
        : t('agent_orchestrator.traces.detail.loadFullArtifact')}
    </Button>
  )
}
