"use client"

import * as React from 'react'
import { Play, ShieldCheck } from 'lucide-react'
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  DrawerBody,
  DrawerFooter,
  DrawerClose,
} from '@open-mercato/ui/primitives/drawer'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { shortCaseId } from '../../../../components/subjectRef'

type ApprovedCase = {
  id: string
  processType: string | null
}

export type RunEvaluationDrawerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentId: string
  agentLabel: string
  onStarted: () => void
}

const ALL_CASES = '__all__'
const FORM_ID = 'agent-orchestrator-run-evaluation-form'
export const SNAPSHOT_NONE = '__none__'
export const SNAPSHOT_LATEST = 'latest'
const HASH_PIN_PREFIX = 'sha256:'
const HASH_DISPLAY_LENGTH = 12

export function knownSnapshotHashes(items: ReadonlyArray<Record<string, unknown>>): string[] {
  const hashes: string[] = []
  for (const item of items) {
    for (const candidate of [readString(item, 'manifest_hash', 'manifestHash'), readString(item, 'eval_set_version', 'evalSetVersion')]) {
      if (candidate.startsWith(HASH_PIN_PREFIX) && !hashes.includes(candidate)) hashes.push(candidate)
    }
  }
  return hashes
}

export function shortSnapshotHash(hash: string): string {
  const digest = hash.slice(HASH_PIN_PREFIX.length)
  return digest.length > HASH_DISPLAY_LENGTH ? `${HASH_PIN_PREFIX}${digest.slice(0, HASH_DISPLAY_LENGTH)}…` : hash
}

export function isHashSnapshot(snapshot: string): boolean {
  return snapshot.startsWith(HASH_PIN_PREFIX)
}

export function parseMinPassScore(
  value?: string | number | null,
): { valid: true; value: number | null } | { valid: false; value: null } {
  if (value === undefined || value === null) return { valid: true, value: null }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && value <= 1
      ? { valid: true, value }
      : { valid: false, value: null }
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { valid: true, value: null }
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? { valid: true, value: parsed }
    : { valid: false, value: null }
}

export function canSubmitEvalRun(options: {
  caseCount: number
  snapshot: string
  minPassScore?: string | number | null
}): boolean {
  if (!(options.caseCount > 0 || isHashSnapshot(options.snapshot))) return false
  return parseMinPassScore(options.minPassScore).valid
}

export function buildEvalRunRequestBody(options: {
  agentId: string
  caseIds: ReadonlyArray<string>
  selection: string
  snapshot: string
  repeatCount: number
  judgeMayGate: boolean
  minPassScore?: string | number | null
}): Record<string, unknown> {
  const pinned = options.snapshot !== SNAPSHOT_NONE
  const replaysWholeSet = options.selection === ALL_CASES || isHashSnapshot(options.snapshot)
  const evalCaseIds = replaysWholeSet ? (pinned ? null : [...options.caseIds]) : [options.selection]
  const parsedMinPassScore = parseMinPassScore(options.minPassScore)
  return {
    agentDefinitionId: options.agentId,
    ...(evalCaseIds ? { evalCaseIds } : {}),
    ...(pinned ? { snapshot: options.snapshot } : {}),
    repeatCount: options.repeatCount,
    judgeMayGate: options.judgeMayGate,
    ...(parsedMinPassScore.valid && parsedMinPassScore.value !== null
      ? { minPassScore: parsedMinPassScore.value }
      : {}),
  }
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

/**
 * Triggers an evaluation run (`POST /eval-runs`) for the host agent against its
 * approved eval cases. Eval runs are `source=eval`: they replay fresh inference
 * under the agent's own principal, propose-only, and never touch production
 * metrics or caseload.
 */
export function RunEvaluationDrawer({ open, onOpenChange, agentId, agentLabel, onStarted }: RunEvaluationDrawerProps) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [cases, setCases] = React.useState<ApprovedCase[]>([])
  const [isLoading, setIsLoading] = React.useState(false)
  const [selection, setSelection] = React.useState<string>(ALL_CASES)
  const [repeatCount, setRepeatCount] = React.useState(1)
  const [minPassScore, setMinPassScore] = React.useState('')
  const [judgeMayGate, setJudgeMayGate] = React.useState(false)
  const [snapshot, setSnapshot] = React.useState<string>(SNAPSHOT_NONE)
  const [knownHashes, setKnownHashes] = React.useState<string[]>([])
  const [isBusy, setIsBusy] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.agentDetail.runEvaluation',
    blockedMessage: t('agent_orchestrator.evalCases.flash.actionError'),
  })

  React.useEffect(() => {
    if (!open) return
    setSelection(ALL_CASES)
    setRepeatCount(1)
    setMinPassScore('')
    setJudgeMayGate(false)
    setSnapshot(SNAPSHOT_NONE)
    setKnownHashes([])
    setCases([])
    let cancelled = false
    setIsLoading(true)
    void apiCall<{ items?: Array<Record<string, unknown>> }>(
      `/api/agent_orchestrator/eval-runs?agentDefinitionId=${encodeURIComponent(agentId)}&pageSize=100`,
      undefined,
      { fallback: { items: [] } },
    ).then((call) => {
      if (cancelled) return
      setKnownHashes(knownSnapshotHashes(Array.isArray(call.result?.items) ? call.result.items : []))
    })
    void apiCall<{ items?: Array<Record<string, unknown>> }>(
      `/api/agent_orchestrator/eval-cases?agentDefinitionId=${encodeURIComponent(agentId)}&status=approved&pageSize=100`,
      undefined,
      { fallback: { items: [] } },
    ).then((call) => {
      if (cancelled) return
      const items = Array.isArray(call.result?.items) ? call.result.items : []
      setCases(
        items
          .map((item): ApprovedCase | null => {
            const id = readString(item, 'id')
            if (!id) return null
            return { id, processType: readString(item, 'process_type', 'processType') || null }
          })
          .filter((row): row is ApprovedCase => !!row),
      )
      setIsLoading(false)
    })
    return () => { cancelled = true }
  }, [open, agentId, scopeVersion])

  const minPassScoreInvalid = !parseMinPassScore(minPassScore).valid

  const submit = React.useCallback(async () => {
    if (minPassScoreInvalid) {
      flash(
        t(
          'agent_orchestrator.agentDetail.evaluation.run.minPassScoreInvalid',
          'Enter a number between 0 and 1, or leave blank.',
        ),
        'error',
      )
      return
    }
    if (!canSubmitEvalRun({ caseCount: cases.length, snapshot, minPassScore })) {
      flash(t('agent_orchestrator.agentDetail.evaluation.run.noApproved', 'This agent has no approved cases to evaluate.'), 'error')
      return
    }
    setIsBusy(true)
    try {
      await runMutation({
        operation: () =>
          apiCallOrThrow<{ suiteRunId?: string }>(
            '/api/agent_orchestrator/eval-runs',
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(
                buildEvalRunRequestBody({
                  agentId,
                  caseIds: cases.map((row) => row.id),
                  selection,
                  snapshot,
                  repeatCount,
                  judgeMayGate,
                  minPassScore,
                }),
              ),
            },
          ),
        context: { retryLastMutation },
      })
      flash(t('agent_orchestrator.agentDetail.evaluation.run.started', 'Evaluation started.'), 'success')
      onOpenChange(false)
      onStarted()
    } catch (err) {
      flash(err instanceof Error ? err.message : t('agent_orchestrator.evalCases.flash.actionError'), 'error')
    } finally {
      setIsBusy(false)
    }
  }, [selection, cases, agentId, snapshot, repeatCount, judgeMayGate, minPassScore, minPassScoreInvalid, runMutation, retryLastMutation, onOpenChange, onStarted, t])

  const noApproved = !isLoading && cases.length === 0
  const hashPinned = isHashSnapshot(snapshot)
  const showForm = !isLoading && (cases.length > 0 || knownHashes.length > 0)
  const submitBlocked = !canSubmitEvalRun({ caseCount: cases.length, snapshot, minPassScore })

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent side="right" className="max-w-lg">
        <DrawerHeader leading={<Play className="size-5" />}>
          <span className="text-xs font-medium uppercase tracking-wide text-brand-violet">
            {t('agent_orchestrator.agentDetail.evaluation.section.runs', 'Runs')}
          </span>
          <DrawerTitle>{t('agent_orchestrator.agentDetail.evaluation.run.title', 'Run evaluation')}</DrawerTitle>
          <DrawerDescription>{agentLabel || agentId}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="space-y-5 pb-6">
          <div className="flex items-start gap-2.5 rounded-lg bg-muted px-3.5 py-2.5 text-sm text-foreground">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span>
              {t(
                'agent_orchestrator.agentDetail.evaluation.run.sourceNote',
                'Eval runs are source=eval — fresh, propose-only inference that never touches production metrics or caseload.',
              )}
            </span>
          </div>

          {isLoading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              {t('agent_orchestrator.agentDetail.evaluation.run.loadingCases', 'Loading approved cases…')}
            </div>
          ) : !showForm ? (
            <p className="py-4 text-sm text-muted-foreground">
              {t('agent_orchestrator.agentDetail.evaluation.run.noApproved', 'This agent has no approved cases to evaluate.')}
            </p>
          ) : (
            <form
              id={FORM_ID}
              className="space-y-5"
              onSubmit={(event) => { event.preventDefault(); void submit() }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void submit()
                }
              }}
            >
              {noApproved && !hashPinned ? (
                <p className="text-sm text-muted-foreground">
                  {t('agent_orchestrator.agentDetail.evaluation.run.noApproved', 'This agent has no approved cases to evaluate.')}
                </p>
              ) : null}
              <div className="space-y-2">
                <Label htmlFor="run-eval-case-set">
                  {t('agent_orchestrator.agentDetail.evaluation.run.caseSet', 'Case set')}
                </Label>
                <Select value={hashPinned ? ALL_CASES : selection} onValueChange={setSelection} disabled={hashPinned}>
                  <SelectTrigger id="run-eval-case-set">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_CASES}>
                      {hashPinned
                        ? t('agent_orchestrator.agentDetail.evaluation.run.allInSnapshot', 'All cases in the frozen snapshot')
                        : t('agent_orchestrator.agentDetail.evaluation.run.allApproved', 'All approved cases ({count})', { count: cases.length })}
                    </SelectItem>
                    {hashPinned ? null : cases.map((row) => (
                      <SelectItem key={row.id} value={row.id}>
                        {row.processType ? `${row.processType} · ${shortCaseId(row.id)}` : shortCaseId(row.id)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="run-eval-snapshot">
                  {t('agent_orchestrator.agentDetail.evaluation.run.snapshot', 'Snapshot')}
                </Label>
                <Select value={snapshot} onValueChange={setSnapshot}>
                  <SelectTrigger id="run-eval-snapshot">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SNAPSHOT_NONE}>
                      {t('agent_orchestrator.agentDetail.evaluation.run.snapshotNone', 'None (current cases, unpinned)')}
                    </SelectItem>
                    <SelectItem value={SNAPSHOT_LATEST}>
                      {t('agent_orchestrator.agentDetail.evaluation.run.snapshotLatest', 'Latest (freeze now)')}
                    </SelectItem>
                    {knownHashes.map((hash) => (
                      <SelectItem key={hash} value={hash}>
                        <span className="font-mono">{shortSnapshotHash(hash)}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t(
                    'agent_orchestrator.agentDetail.evaluation.run.snapshotHint',
                    'Pin the run to a frozen eval-set manifest so its baseline compares only against the identical dataset.',
                  )}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="run-eval-repeat">
                  {t('agent_orchestrator.agentDetail.evaluation.run.repeatCount', 'Repeat count')}
                </Label>
                <Input
                  id="run-eval-repeat"
                  type="number"
                  min={1}
                  max={20}
                  value={repeatCount}
                  onChange={(event) => {
                    const next = Number(event.target.value)
                    setRepeatCount(Number.isFinite(next) ? Math.min(20, Math.max(1, Math.round(next))) : 1)
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  {t('agent_orchestrator.agentDetail.evaluation.run.repeatHint', 'Replay each case this many times to measure model/judge variance.')}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="run-eval-min-pass-score">
                  {t('agent_orchestrator.agentDetail.evaluation.run.minPassScore', 'Minimum pass score')}
                </Label>
                <Input
                  id="run-eval-min-pass-score"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={minPassScoreInvalid}
                  placeholder={t('agent_orchestrator.agentDetail.evaluation.run.minPassScorePlaceholder', 'e.g. 0.8')}
                  value={minPassScore}
                  onChange={(event) => setMinPassScore(event.target.value)}
                />
                {minPassScoreInvalid ? (
                  <p role="alert" className="text-xs text-status-error-text">
                    {t(
                      'agent_orchestrator.agentDetail.evaluation.run.minPassScoreInvalid',
                      'Enter a number between 0 and 1, or leave blank.',
                    )}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t(
                      'agent_orchestrator.agentDetail.evaluation.run.minPassScoreHint',
                      'Optional threshold (0–1). Leave blank for no minimum; runs finishing below it fail.',
                    )}
                  </p>
                )}
              </div>

              <SwitchField
                checked={judgeMayGate}
                onCheckedChange={setJudgeMayGate}
                label={t('agent_orchestrator.agentDetail.evaluation.run.judgeGate', 'Let LLM judges gate')}
                description={t(
                  'agent_orchestrator.agentDetail.evaluation.run.judgeGateHint',
                  'When on, rubric verdicts from LLM-judge assertions may decide pass/fail for this run.',
                )}
              />
            </form>
          )}
        </DrawerBody>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button type="button" variant="outline">
              {t('agent_orchestrator.proposal.actions.cancelEdit', 'Cancel')}
            </Button>
          </DrawerClose>
          <Button type="submit" form={FORM_ID} disabled={isBusy || isLoading || !showForm || submitBlocked}>
            {isBusy ? <Spinner className="size-4" /> : <Play className="size-4" />}
            {t('agent_orchestrator.agentDetail.evaluation.run.submit', 'Run evaluation')}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

export default RunEvaluationDrawer
