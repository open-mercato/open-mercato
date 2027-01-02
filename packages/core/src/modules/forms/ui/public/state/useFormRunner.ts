"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePortalAppEvent } from '@open-mercato/ui/portal/hooks/usePortalAppEvent'
import type {
  RunnerActiveFormResponse,
  RunnerActor,
  RunnerErrorCode,
  RunnerFieldDescriptor,
  RunnerLoadError,
  RunnerRevision,
  RunnerSaveState,
  RunnerSchema,
  RunnerSection,
  RunnerSubmission,
} from '../types'
import { mergeOnConflict, useAutosave } from './useAutosave'
import { createAuthRuntimeClient, resolveRunnerLocale, type RuntimeClient } from './runtime-client'
import { collectMissingRequired, deriveLogicState } from './logic-derivation'
import type { LogicState } from '../../../services/form-logic-evaluator'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const DEFAULT_AUTOSAVE_MS = (() => {
  const raw =
    typeof process !== 'undefined' && process.env
      ? process.env.NEXT_PUBLIC_FORMS_AUTOSAVE_INTERVAL_MS ?? process.env.FORMS_AUTOSAVE_INTERVAL_MS
      : undefined
  if (!raw) return 10_000
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10_000
})()

export type RunnerStage =
  | 'loading'
  | 'resume_gate'
  | 'ready'
  | 'review'
  | 'submitting'
  | 'completed'
  | 'error'

export type SubmissionListItem = RunnerSubmission

export type UseFormRunnerArgs = {
  formKey: string
  subjectType: string
  subjectId: string
  /** Pre-existing submission id, when resuming via `/submissions/:id/continue`. */
  initialSubmissionId?: string
  /** Override the autosave debounce (ms). Defaults to FORMS_AUTOSAVE_INTERVAL_MS or 10s. */
  autosaveIntervalMs?: number
  /**
   * Transport client backing the six runtime operations. Omitted ⇒ the default
   * authenticated client that calls `/api/forms/form-submissions` and the
   * by-key active-schema endpoint.
   */
  client?: RuntimeClient
  /**
   * Locale to open the form in, e.g. a personal invitation's locale. Used only
   * when the form supports it; otherwise the form's default locale applies.
   */
  initialLocale?: string | null
}

type StartedState = {
  submission: RunnerSubmission
  revision: RunnerRevision
  decodedData: Record<string, unknown>
  actors: RunnerActor[]
}

export type UseFormRunnerResult = {
  stage: RunnerStage
  loadError: RunnerLoadError | null
  saveState: RunnerSaveState
  schemaResponse: RunnerActiveFormResponse | null
  schema: RunnerSchema | null
  sections: RunnerSection[]
  fieldOrder: string[]
  visibleFieldIndex: Record<string, RunnerFieldDescriptor>
  /**
   * Live reactive logic state derived from the current answers — conditional
   * visibility (`x-om-visibility-if`), computed variables (`x-om-variables`),
   * recall-token resolution, and section jumps (`x-om-jumps`). `null` until a
   * schema is loaded. Mirrors the reactive runner's `evaluateFormLogic` so the
   * public runner converges on the same behaviour (R-6).
   */
  logicState: LogicState | null
  submission: RunnerSubmission | null
  submissionRevision: RunnerRevision | null
  submissionActors: RunnerActor[]
  decodedData: Record<string, unknown>
  values: Record<string, unknown>
  conflictKeys: string[]
  resumeCandidates: RunnerSubmission[]
  currentSectionIndex: number
  setCurrentSectionIndex: (next: number) => void
  setFieldValue: (fieldKey: string, value: unknown) => void
  locale: string
  setLocale: (next: string) => void
  startNewSubmission: () => Promise<void>
  resumeExistingSubmission: (submissionId: string) => Promise<void>
  enterReview: () => void
  exitReview: () => void
  submit: () => Promise<void>
  validateSection: (sectionIndex: number) => string[]
  flushAutosave: () => Promise<void>
  /** Active transport client — exposed so file fields can build an uploader. */
  client: RuntimeClient
}

export function useFormRunner(args: UseFormRunnerArgs): UseFormRunnerResult {
  const t = useT()
  const {
    formKey,
    subjectType,
    subjectId,
    initialSubmissionId,
    autosaveIntervalMs = DEFAULT_AUTOSAVE_MS,
  } = args
  const initialLocaleRef = useRef(args.initialLocale)
  initialLocaleRef.current = args.initialLocale

  const client = useMemo<RuntimeClient>(
    () => args.client ?? createAuthRuntimeClient({ formKey, subjectType, subjectId }),
    [args.client, formKey, subjectType, subjectId],
  )

  const [stage, setStage] = useState<RunnerStage>('loading')
  const [loadError, setLoadError] = useState<RunnerLoadError | null>(null)
  const [schemaResponse, setSchemaResponse] = useState<RunnerActiveFormResponse | null>(null)
  const [submission, setSubmission] = useState<RunnerSubmission | null>(null)
  const [submissionRevision, setSubmissionRevision] = useState<RunnerRevision | null>(null)
  const [submissionActors, setSubmissionActors] = useState<RunnerActor[]>([])
  const [decodedData, setDecodedData] = useState<Record<string, unknown>>({})
  const [values, setValues] = useState<Record<string, unknown>>({})
  const [resumeCandidates, setResumeCandidates] = useState<RunnerSubmission[]>([])
  const [conflictKeys, setConflictKeys] = useState<string[]>([])
  const [currentSectionIndex, setCurrentSectionIndex] = useState(0)
  const [locale, setLocaleState] = useState<string>('en')
  const [saveState, setSaveState] = useState<RunnerSaveState>({ status: 'idle' })
  const [dirtyKey, setDirtyKey] = useState(0)

  const dirtyFieldsRef = useRef<Record<string, unknown>>({})
  const baseSnapshotRef = useRef<Record<string, unknown>>({})
  const flushingRef = useRef(false)
  const submissionGeneration = useRef(0)
  const userSelectedLocaleRef = useRef(false)

  const schema = schemaResponse?.schema ?? null
  const sections: RunnerSection[] = useMemo(() => {
    if (!schema) return []
    const declared = Array.isArray(schema['x-om-sections']) ? schema['x-om-sections'] : []
    if (declared.length > 0) return declared
    if (schema.properties) {
      const allKeys = Object.keys(schema.properties)
      return [
        { key: '__default', title: { [locale]: t('forms.runner.title', { fallback: 'Form' }) }, fieldKeys: allKeys },
      ]
    }
    return []
  }, [schema, locale, t])

  const fieldOrder = useMemo(() => {
    if (!schema?.properties) return []
    const keys = Object.keys(schema.properties)
    if (sections.length === 0) return keys
    const ordered: string[] = []
    const seen = new Set<string>()
    for (const section of sections) {
      for (const key of section.fieldKeys) {
        if (keys.includes(key) && !seen.has(key)) {
          ordered.push(key)
          seen.add(key)
        }
      }
    }
    for (const key of keys) {
      if (!seen.has(key)) ordered.push(key)
    }
    return ordered
  }, [schema, sections])

  const visibleFieldIndex = useMemo(() => {
    if (!schemaResponse) return {}
    return schemaResponse.fieldIndex
  }, [schemaResponse])

  // Reactive logic state — recomputed whenever answers change so conditional
  // visibility, variables, recall, and jumps stay live (matches the reactive
  // runner). The public transport carries no hidden values, so we pass `{}`;
  // `evaluateFormLogic` still applies declared hidden-field defaults.
  const logicState = useMemo<LogicState | null>(
    () => deriveLogicState({ schema, values, hidden: {}, locale }),
    [schema, values, locale],
  )

  const setLocale = useCallback((next: string) => {
    userSelectedLocaleRef.current = true
    setLocaleState(next)
  }, [])

  const setCurrentSection = useCallback((next: number) => {
    setCurrentSectionIndex(next)
  }, [])

  const captureStarted = useCallback((started: StartedState) => {
    flushingRef.current = false
    setSubmission(started.submission)
    setSubmissionRevision(started.revision)
    setSubmissionActors(started.actors)
    setDecodedData(started.decodedData)
    setValues({ ...started.decodedData })
    baseSnapshotRef.current = { ...started.decodedData }
    dirtyFieldsRef.current = {}
    setConflictKeys([])
    setSaveState({ status: 'idle' })
  }, [])

  const loadActiveSchema = useCallback(async () => {
    return client.loadActiveSchema()
  }, [client])

  const startNewSubmission = useCallback(async () => {
    const generation = ++submissionGeneration.current
    setStage('loading')
    setLoadError(null)
    setSaveState({ status: 'idle' })
    try {
      const started = await client.startSubmission()
      if (generation !== submissionGeneration.current) return
      captureStarted(started)
      setStage('ready')
      setCurrentSectionIndex(0)
    } catch (error) {
      if (generation !== submissionGeneration.current) return
      reportTelemetryError(error, { module: 'forms', code: 'forms.runner_start_failed' })
      setLoadError(isRunnerError(error) ? error : makeError('UNKNOWN', extractErrorMessage(error)))
      setStage('error')
    }
  }, [client, captureStarted])

  const resumeExistingSubmission = useCallback(async (submissionId: string) => {
    if (!schemaResponse) return
    const generation = ++submissionGeneration.current
    setStage('loading')
    setLoadError(null)
    setSaveState({ status: 'idle' })
    try {
      const view = await client.loadSubmissionDetail(submissionId, schemaResponse.form.id)
      if (generation !== submissionGeneration.current) return
      captureStarted(view)
      setStage('ready')
      setCurrentSectionIndex(0)
    } catch (error) {
      if (generation !== submissionGeneration.current) return
      reportTelemetryError(error, { module: 'forms', code: 'forms.runner_resume_failed' })
      setLoadError(isRunnerError(error) ? error : makeError('UNKNOWN', extractErrorMessage(error)))
      setStage('error')
    }
  }, [client, schemaResponse, captureStarted])

  // ---------- Initial load ----------
  useEffect(() => {
    let cancelled = false
    const generation = ++submissionGeneration.current
    const isCurrent = () => !cancelled && generation === submissionGeneration.current
    setStage('loading')
    setLoadError(null)
    setSchemaResponse(null)
    setSubmission(null)
    setSubmissionRevision(null)
    setSubmissionActors([])
    setDecodedData({})
    setValues({})
    setResumeCandidates([])
    setConflictKeys([])
    setCurrentSectionIndex(0)
    setSaveState({ status: 'idle' })
    dirtyFieldsRef.current = {}
    baseSnapshotRef.current = {}
    flushingRef.current = false
    userSelectedLocaleRef.current = false
    async function load() {
      try {
        const schemaResp = await loadActiveSchema()
        if (!isCurrent()) return
        setSchemaResponse(schemaResp)
        if (!userSelectedLocaleRef.current) {
          setLocaleState(
            resolveRunnerLocale(initialLocaleRef.current, schemaResp.form.supportedLocales)
              ?? schemaResp.form.defaultLocale,
          )
        }

        if (initialSubmissionId) {
          const view = await client.loadSubmissionDetail(initialSubmissionId, schemaResp.form.id)
          if (!isCurrent()) return
          captureStarted(view)
          setStage('ready')
          return
        }

        const candidates = await client.loadResumeCandidates(schemaResp.form.id)
        if (!isCurrent()) return
        setResumeCandidates(candidates)
        if (candidates.length > 0) {
          setStage('resume_gate')
        } else {
          try {
            await startNewSubmissionInternal()
          } catch (error) {
            if (isCurrent()) {
              const err = isRunnerError(error)
                ? error
                : makeError('UNKNOWN', extractErrorMessage(error))
              setLoadError(err)
              setStage('error')
            }
          }
        }
      } catch (error) {
        if (!isCurrent()) return
        const err = isRunnerError(error)
          ? error
          : makeError('UNKNOWN', extractErrorMessage(error))
        setLoadError(err)
        setStage('error')
      }
    }

    async function startNewSubmissionInternal() {
      const started = await client.startSubmission()
      if (!isCurrent()) return
      captureStarted(started)
      setStage('ready')
    }

    load()
    return () => {
      cancelled = true
      submissionGeneration.current += 1
    }
  }, [
    client,
    formKey,
    subjectType,
    subjectId,
    initialSubmissionId,
    loadActiveSchema,
    captureStarted,
  ])

  // ---------- Field updates ----------
  const setFieldValue = useCallback((fieldKey: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [fieldKey]: value }))
    dirtyFieldsRef.current = { ...dirtyFieldsRef.current, [fieldKey]: value }
    setConflictKeys((prev) => prev.filter((entry) => entry !== fieldKey))
    setSaveState({ status: 'dirty' })
    setDirtyKey((prev) => prev + 1)
  }, [])

  const handleConflict = useCallback(async () => {
    if (!submission) return
    const generation = submissionGeneration.current
    try {
      const view = await client.loadSubmissionDetail(submission.id)
      if (generation !== submissionGeneration.current) return
      const merged = mergeOnConflict({
        localDirty: { ...dirtyFieldsRef.current },
        baseSnapshot: { ...baseSnapshotRef.current },
        serverFresh: view.decodedData,
      })
      setSubmission(view.submission)
      setSubmissionRevision(view.revision)
      setSubmissionActors(view.actors)
      setDecodedData(view.decodedData)
      setValues(merged.merged)
      baseSnapshotRef.current = { ...view.decodedData }
      setConflictKeys(merged.conflictingKeys)
      // After merge, treat dirty fields as still dirty so the next flush retries with the new base.
      dirtyFieldsRef.current = { ...merged.merged }
      const message = merged.conflictingKeys.length > 0
        ? t('forms.runner.save_indicator.conflict')
        : t('forms.runner.save_indicator.refreshed')
      setSaveState({ status: 'conflict', message })
      setDirtyKey((prev) => prev + 1)
    } catch {
      if (generation !== submissionGeneration.current) return
      setSaveState({ status: 'error', message: t('forms.runner.save.error') })
    }
  }, [client, submission, t])

  // ---------- Autosave flush ----------
  const flushAutosave = useCallback(async () => {
    if (flushingRef.current) return
    if (!submission || !submissionRevision) return
    if (Object.keys(dirtyFieldsRef.current).length === 0) return
    const generation = submissionGeneration.current
    flushingRef.current = true
    setSaveState({ status: 'saving' })
    const dirtySnapshot = { ...dirtyFieldsRef.current }
    try {
      const response = await client.save(submission.id, {
        base_revision_id: submissionRevision.id,
        patch: dirtySnapshot,
      })
      if (generation !== submissionGeneration.current) return
      const refusal = finalRefusalMessageKey(response.status)
      if (refusal) {
        setSaveState({ status: 'error', message: t(refusal), final: true })
        return
      }
      if (response.status === 409) {
        await handleConflict()
        return
      }
      if (response.status < 200 || response.status >= 300 || !response.result) {
        throw new Error(`[internal] Saving was refused with status ${response.status}.`)
      }
      const nextRevision = response.result.revision
      submissionRevisionRef.current = nextRevision
      setSubmissionRevision(nextRevision)
      const remaining: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(dirtyFieldsRef.current)) {
        if (!shallowEqual(value, dirtySnapshot[key])) remaining[key] = value
      }
      dirtyFieldsRef.current = remaining
      baseSnapshotRef.current = { ...baseSnapshotRef.current, ...dirtySnapshot }
      const stamp = new Date().toISOString()
      if (Object.keys(remaining).length > 0) {
        setSaveState({ status: 'dirty' })
      } else {
        setSaveState({ status: 'saved', savedAt: stamp })
      }
    } catch {
      if (generation !== submissionGeneration.current) return
      setSaveState({ status: 'error', message: t('forms.runner.save.error') })
    } finally {
      if (generation === submissionGeneration.current) flushingRef.current = false
    }
  }, [client, handleConflict, submission, submissionRevision, t])

  useAutosave({
    dirtyKey,
    enabled: stage === 'ready' && !!submission,
    intervalMs: autosaveIntervalMs,
    onFlush: flushAutosave,
  })

  // Cross-tab sync: another tab saved or submitted this submission.
  usePortalAppEvent(
    'forms.submission.revision_appended',
    (payload) => {
      const target = (payload as { submissionId?: string }).submissionId
      if (!submission || !target || target !== submission.id) return
      if (flushingRef.current) return
      void handleConflict()
    },
    [submission?.id],
  )

  usePortalAppEvent(
    'forms.submission.submitted',
    (payload) => {
      const target = (payload as { submissionId?: string }).submissionId
      if (!submission || !target || target !== submission.id) return
      setStage('completed')
    },
    [submission?.id],
  )

  // ---------- Validation per section ----------
  // Required-field gating ignores fields hidden by `x-om-visibility-if`: a
  // hidden required field must not block Next / submit (converges with the
  // reactive runner and aligns the client with T1's server-side slicing).
  const validateSection = useCallback((sectionIndex: number): string[] => {
    if (!schemaResponse || !schema) return []
    const section = sections[sectionIndex]
    if (!section) return []
    return collectMissingRequired({
      schema,
      fieldIndex: schemaResponse.fieldIndex,
      sectionFieldKeys: section.fieldKeys,
      values,
      visibleFieldKeys: logicState ? logicState.visibleFieldKeys : null,
    })
  }, [schema, schemaResponse, sections, values, logicState])

  const enterReview = useCallback(() => {
    setStage('review')
  }, [])

  const exitReview = useCallback(() => {
    setStage('ready')
  }, [])

  const submit = useCallback(async () => {
    if (!submission || !submissionRevision) return
    const generation = submissionGeneration.current
    setStage('submitting')
    try {
      // Always flush local edits first so the submit metadata reflects the
      // latest revision id.
      if (Object.keys(dirtyFieldsRef.current).length > 0) {
        await flushAutosave()
      }
      if (generation !== submissionGeneration.current) return
      const response = await client.submit(submission.id, {
        base_revision_id: submissionRevisionRef.current?.id ?? submissionRevision.id,
        submit_metadata: { locale },
      })
      if (generation !== submissionGeneration.current) return
      const refusal = finalRefusalMessageKey(response.status, response.error)
      if (refusal) {
        setSaveState({ status: 'error', message: t(refusal), final: true })
        setStage('review')
        return
      }
      if (response.status === 409) {
        await handleConflict()
        if (generation !== submissionGeneration.current) return
        setStage('review')
        return
      }
      if (response.status < 200 || response.status >= 300 || !response.result) {
        throw new Error(`[internal] Submitting was refused with status ${response.status}.`)
      }
      setSubmission(response.result.submission)
      setStage('completed')
    } catch {
      if (generation !== submissionGeneration.current) return
      setSaveState({ status: 'error', message: t('forms.runner.submit.error') })
      setStage('review')
    }
  }, [client, flushAutosave, handleConflict, locale, submission, submissionRevision, t])

  // Keep a ref to the latest submission revision so `submit` can read the
  // post-flush id without re-binding the callback.
  const submissionRevisionRef = useRef<RunnerRevision | null>(submissionRevision)
  useEffect(() => {
    submissionRevisionRef.current = submissionRevision
  }, [submissionRevision])

  return {
    stage,
    loadError,
    saveState,
    schemaResponse,
    schema,
    sections,
    fieldOrder,
    visibleFieldIndex,
    logicState,
    submission,
    submissionRevision,
    submissionActors,
    decodedData,
    values,
    conflictKeys,
    resumeCandidates,
    currentSectionIndex,
    setCurrentSectionIndex: setCurrentSection,
    setFieldValue,
    locale,
    setLocale,
    startNewSubmission,
    resumeExistingSubmission,
    enterReview,
    exitReview,
    submit,
    validateSection,
    flushAutosave,
    client,
  }
}

// ============================================================================
// Helpers
// ============================================================================

function makeError(code: RunnerErrorCode, message: string): RunnerLoadError {
  return { code, message }
}

function isRunnerError(value: unknown): value is RunnerLoadError {
  return !!value && typeof value === 'object' && 'code' in (value as Record<string, unknown>) && 'message' in (value as Record<string, unknown>)
}

/** Explains refusals that trying again cannot resolve; `null` for all others. */
function finalRefusalMessageKey(status: number, error?: string): string | null {
  if (status === 401) return 'forms.runner.error.access_ended'
  if (error === 'ALREADY_SUBMITTED') return 'forms.runner.error.already_submitted'
  if (error === 'INVALID_STATUS') return 'forms.runner.error.submission_closed'
  if (status === 410 || error === 'SUBMISSION_ERASED') return 'forms.runner.error.closed'
  return null
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (isRunnerError(error)) return error.message
  return 'Unknown error.'
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!shallowEqual(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a as Record<string, unknown>)
    const bKeys = Object.keys(b as Record<string, unknown>)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!shallowEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
        return false
      }
    }
    return true
  }
  return false
}
