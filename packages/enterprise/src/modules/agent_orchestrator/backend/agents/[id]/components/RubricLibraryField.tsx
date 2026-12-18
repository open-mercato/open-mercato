"use client"

import * as React from 'react'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
// TYPE-ONLY imports — erased at compile time, so the rubric library stays server-side.
import type { JudgeRubric } from '../../../../lib/eval/judgeRubric'
import type { RubricDescriptor } from '../../../../lib/eval/rubrics'

type Translate = ReturnType<typeof useT>

export function rubricTitle(entry: RubricDescriptor, t: Translate): string {
  return entry.titleKey ? t(entry.titleKey, entry.title) : entry.title
}

function RubricScoring({ rubric, t }: { rubric: JudgeRubric; t: Translate }) {
  const scoring = rubric.scoring
  if (scoring.kind === 'choice') {
    return (
      <ul className="space-y-1">
        {scoring.choices.map((choice) => (
          <li key={choice.key} className="flex gap-2">
            <span className="font-medium text-foreground">{choice.key}</span>
            <span className="flex-1">{choice.description}</span>
            <span className="shrink-0 tabular-nums">
              {t('agent_orchestrator.evalRubrics.preview.choiceScore', 'score {score}', { score: choice.score })}
            </span>
          </li>
        ))}
      </ul>
    )
  }
  if (scoring.kind === 'binary') {
    return (
      <ul className="space-y-1">
        <li>
          <span className="font-medium text-foreground">{t('agent_orchestrator.evalRubrics.preview.pass', 'Pass')}: </span>
          {scoring.passDescription}
        </li>
        <li>
          <span className="font-medium text-foreground">{t('agent_orchestrator.evalRubrics.preview.fail', 'Fail')}: </span>
          {scoring.failDescription}
        </li>
      </ul>
    )
  }
  const anchors = Object.entries(scoring.anchors ?? {})
  return (
    <div className="space-y-1">
      <p>{t('agent_orchestrator.evalRubrics.preview.scale', 'Score from {min} to {max}', { min: scoring.min, max: scoring.max })}</p>
      {anchors.length > 0 ? (
        <ul className="space-y-1">
          {anchors.map(([point, description]) => (
            <li key={point} className="flex gap-2">
              <span className="font-medium text-foreground tabular-nums">{point}</span>
              <span className="flex-1">{description}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** Read-only view of one library rubric: what the judge is asked, how, and how it scores. */
export function RubricPreview({ entry }: { entry: RubricDescriptor }) {
  const t = useT()
  const { rubric } = entry
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground" data-testid="rubric-preview">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{rubricTitle(entry, t)}</span>
        <Badge variant="secondary">
          {entry.source === 'agent'
            ? t('agent_orchestrator.evalRubrics.source.agent', 'Agent rubric')
            : t('agent_orchestrator.evalRubrics.source.builtin', 'Built-in')}
        </Badge>
      </div>
      {rubric ? <RubricBody rubric={rubric} t={t} /> : (
        <p>{t('agent_orchestrator.evalRubrics.preview.hidden', 'Viewing this agent’s rubric text requires permission to view agents.')}</p>
      )}
    </div>
  )
}

function RubricBody({ rubric, t }: { rubric: JudgeRubric; t: Translate }) {
  return (
    <>
      <p className="whitespace-pre-line">{rubric.promptTemplate}</p>
      {rubric.evaluationSteps?.length ? (
        <div className="space-y-1">
          <p className="font-medium text-foreground">{t('agent_orchestrator.evalRubrics.preview.steps', 'Evaluation steps')}</p>
          <ol className="list-decimal space-y-1 pl-5">
            {rubric.evaluationSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}
      <div className="space-y-1">
        <p className="font-medium text-foreground">{t('agent_orchestrator.evalRubrics.preview.scoring', 'Scoring')}</p>
        <RubricScoring rubric={rubric} t={t} />
      </div>
      <p className="text-xs">
        {t(
          'agent_orchestrator.evalRubrics.preview.settings',
          '{samples} sample(s), temperature {temperature}, pass threshold {threshold}',
          { samples: rubric.samples, temperature: rubric.temperature, threshold: rubric.threshold },
        )}
      </p>
    </>
  )
}

/**
 * The `rubricRef` control of an `llm_judge` assertion: pick a library rubric by
 * title and read its wording before using it. Free text stays allowed because a
 * wildcard assertion may name a rubric another agent declares.
 */
export function RubricLibraryField({
  id,
  value,
  onChange,
  disabled,
  rubrics,
  wildcard = false,
}: {
  id: string
  value: unknown
  onChange: (next: string) => void
  disabled?: boolean
  rubrics: RubricDescriptor[]
  wildcard?: boolean
}) {
  const t = useT()
  const current = typeof value === 'string' ? value.trim() : ''
  const options = React.useMemo<ComboboxOption[]>(
    () =>
      rubrics.map((entry) => {
        const label = rubricTitle(entry, t)
        return { value: entry.key, label, description: label === entry.key ? null : entry.key }
      }),
    [rubrics, t],
  )
  const selected = current ? rubrics.find((entry) => entry.key === current) : undefined
  return (
    <div className="space-y-2">
      <ComboboxInput
        id={id}
        value={current}
        onChange={onChange}
        placeholder={t('agent_orchestrator.evalRubrics.placeholder', 'Choose a library rubric')}
        suggestions={options}
        seedOptions={options}
        allowCustomValues
        clearable
        disabled={disabled}
      />
      {selected ? <RubricPreview entry={selected} /> : null}
      {current && !selected && rubrics.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {wildcard
            ? t(
                'agent_orchestrator.evalRubrics.preview.notListed',
                'Not in this agent’s library. A wildcard assertion resolves it for each agent when the eval runs.',
              )
            : t(
                'agent_orchestrator.evalRubrics.preview.unknown',
                'This agent has no rubric with this key, so saving will be refused.',
              )}
        </p>
      ) : null}
    </div>
  )
}

function readRubricList(value: unknown): RubricDescriptor[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (entry): entry is RubricDescriptor =>
      Boolean(entry) && typeof entry === 'object' && typeof (entry as { key?: unknown }).key === 'string' && (entry as { key: string }).key.length > 0,
  )
}

/**
 * The rubric library a `{ rubricRef }` resolves against for `agentId`: that
 * agent's own rubrics, then the built-ins it does not shadow. Refetched when the
 * target changes, so two agents sharing a key each preview their own rubric.
 */
export function useRubricLibrary(agentId: string | null): RubricDescriptor[] {
  const scopeVersion = useOrganizationScopeVersion()
  const [library, setLibrary] = React.useState<{ agentId: string | null; scopeVersion: number; rubrics: RubricDescriptor[] }>({
    agentId: null,
    scopeVersion,
    rubrics: [],
  })
  React.useEffect(() => {
    let cancelled = false
    const query = agentId ? `?agentDefinitionId=${encodeURIComponent(agentId)}` : ''
    void apiCall<{ rubrics?: unknown }>(`/api/agent_orchestrator/eval-scorers${query}`, undefined, {
      fallback: { rubrics: [] },
    }).then((call) => {
      if (cancelled) return
      setLibrary({ agentId, scopeVersion, rubrics: call.ok ? readRubricList(call.result?.rubrics) : [] })
    })
    return () => {
      cancelled = true
    }
  }, [agentId, scopeVersion])
  return library.agentId === agentId && library.scopeVersion === scopeVersion ? library.rubrics : []
}

/**
 * `RubricLibraryField` bound to the assertion's current target. A wildcard (or
 * not yet chosen) target previews against `fallbackAgentId` — the agent whose
 * page the form was opened from.
 */
export function TargetedRubricLibraryField({
  appliesTo,
  fallbackAgentId,
  ...props
}: Omit<React.ComponentProps<typeof RubricLibraryField>, 'rubrics' | 'wildcard'> & {
  appliesTo: unknown
  fallbackAgentId: string | null
}) {
  const target = typeof appliesTo === 'string' ? appliesTo.trim() : ''
  const wildcard = target === '*'
  const rubrics = useRubricLibrary(target && !wildcard ? target : fallbackAgentId || null)
  return <RubricLibraryField {...props} rubrics={rubrics} wildcard={wildcard} />
}

export default RubricLibraryField
