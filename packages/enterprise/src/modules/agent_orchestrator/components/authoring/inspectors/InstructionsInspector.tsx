"use client"

import * as React from 'react'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatNumber } from '../../types'
import { formatUsdEstimate, type AuthoringTokenBreakdown } from '../orbTokenEstimate'
import type { AgentDefinitionFormState } from '../types'

const MAX_INSTRUCTIONS_CHARS = 32_768

type InstructionsInspectorProps = {
  form: AgentDefinitionFormState
  tokens: AuthoringTokenBreakdown
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function InstructionsInspector({
  form,
  tokens,
  fieldErrors,
  disabled,
  onChange,
}: InstructionsInspectorProps) {
  const t = useT()
  const locale = useLocale()
  const err = fieldErrors.instructions?.[0] ?? null

  return (
    <div className="space-y-4" data-testid="inspector-instructions">
      <div className="space-y-1.5">
        <Label htmlFor="agent-def-instructions">
          {t('agent_orchestrator.authoring.fields.systemInstructions', 'System instructions *')}
        </Label>
        <Textarea
          id="agent-def-instructions"
          value={form.instructions}
          disabled={disabled}
          onChange={(e) => onChange('instructions', e.target.value)}
          rows={16}
          className="font-mono text-xs leading-relaxed"
          placeholder={t('agent_orchestrator.authoring.placeholders.instructions', 'You are a propose-only assistant…')}
        />
        {err ? <p className="text-xs text-status-error-text">{err}</p> : null}
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-lg border border-border bg-muted/50 p-2.5">
          <div className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.instructions.tokensLabel', 'Tokens')}
          </div>
          <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
            {formatNumber(tokens.instructionsTokens, locale)}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-muted/50 p-2.5">
          <div className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.instructions.costPerRunLabel', 'Cost / run')}
          </div>
          <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
            {formatUsdEstimate(tokens.instructionsCostPerRunUsd)}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-muted/50 p-2.5">
          <div className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.instructions.shareOfPromptLabel', 'Share of prompt')}
          </div>
          <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
            {`${tokens.instructionsSharePct}%`}
          </div>
        </div>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(
          'agent_orchestrator.authoring.instructions.metaSummary',
          'Sent again on every step, so {steps} steps bill {billed} tokens. {chars} of {maxChars} characters used. Encrypted at rest.',
          {
            steps: tokens.expectedSteps,
            billed: formatNumber(tokens.instructionsBilledTokens, locale) ?? String(tokens.instructionsBilledTokens),
            chars: formatNumber(form.instructions.length, locale) ?? String(form.instructions.length),
            maxChars: formatNumber(MAX_INSTRUCTIONS_CHARS, locale) ?? String(MAX_INSTRUCTIONS_CHARS),
          },
        )}
      </p>
    </div>
  )
}
