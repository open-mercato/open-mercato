"use client"

import * as React from 'react'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { parseSampleInputObject } from '../orbTokenEstimate'
import type { AgentDefinitionFormState } from '../types'

type SampleInputInspectorProps = {
  form: AgentDefinitionFormState
  sampleTokens: number
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function SampleInputInspector({
  form,
  sampleTokens,
  fieldErrors,
  disabled,
  onChange,
}: SampleInputInspectorProps) {
  const t = useT()
  const parsed = React.useMemo(() => parseSampleInputObject(form.sampleInputText), [form.sampleInputText])
  const errText = fieldErrors.sampleInput?.[0] ?? null

  return (
    <div className="space-y-3" data-testid="inspector-sample">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="agent-def-sample-input">
            {t('agent_orchestrator.authoring.fields.sampleInputShort', 'Sample input JSON')}
          </Label>
          <span className="font-mono text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.tokensShort', '{count} tok', { count: sampleTokens })}
          </span>
        </div>
        <Textarea
          id="agent-def-sample-input"
          value={form.sampleInputText}
          disabled={disabled}
          onChange={(e) => onChange('sampleInputText', e.target.value)}
          rows={12}
          spellCheck={false}
          className="font-mono text-xs leading-relaxed"
          placeholder={'{\n  "dealId": "sample-123"\n}'}
        />
      </div>

      <p
        role="status"
        className={cn(
          'text-xs',
          parsed.state === 'invalid'
            ? 'text-status-error-text'
            : parsed.state === 'valid'
              ? 'text-status-success-text'
              : 'text-muted-foreground',
        )}
      >
        {parsed.state === 'empty'
          ? t('agent_orchestrator.authoring.sample.emptyStatus', 'Empty. The test will run without input.')
          : parsed.state === 'valid'
            ? t('agent_orchestrator.authoring.sample.validStatus', 'Valid JSON object.')
            : t(
                'agent_orchestrator.authoring.sample.invalidStatus',
                'This is not a valid JSON object yet, so testing and publishing are paused.',
              )}
      </p>

      {errText ? <p className="text-xs text-status-error-text">{errText}</p> : null}

      <p className="text-xs text-muted-foreground">
        {t(
          'agent_orchestrator.authoring.sample.securityNote',
          'Use synthetic data only, never live customer details. Encrypted at rest, visible to agent authors, 32 KB at most.',
        )}
      </p>
    </div>
  )
}
