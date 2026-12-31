"use client"

import * as React from 'react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { buildManagedProposalSchema, type AuthoringResultKind, type VisualFieldRow } from './types'
import {
  areVisualFieldNamesValid,
  isOutcomeSchemaTextValid,
  outcomeSchemaToVisualFields,
  validateOutcomeSchemaClient,
  visualFieldsToObjectSchema,
} from './schemaValidation'
import { VisualFieldBuilder } from './VisualFieldBuilder'

type OutcomeSchemaEditorProps = {
  value: Record<string, unknown>
  jsonText: string
  resultKind: AuthoringResultKind
  allowedActions: readonly string[]
  pendingVisualFields: VisualFieldRow[] | null
  onPendingVisualFieldsChange: (next: VisualFieldRow[] | null) => void
  onChange: (next: Record<string, unknown>, jsonText?: string) => void
  onJsonTextChange: (text: string) => void
  disabled?: boolean
}

export function OutcomeSchemaEditor({
  value,
  jsonText,
  resultKind,
  allowedActions,
  pendingVisualFields,
  onPendingVisualFieldsChange,
  onChange,
  onJsonTextChange,
  disabled = false,
}: OutcomeSchemaEditorProps) {
  const t = useT()
  const [tab, setTab] = React.useState<'visual' | 'json' | 'full'>(() =>
    isOutcomeSchemaTextValid(jsonText) ? 'visual' : 'json',
  )
  const [jsonParseError, setJsonParseError] = React.useState<string | null>(() =>
    isOutcomeSchemaTextValid(jsonText) ? null : t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON'),
  )
  const [visualFields, setVisualFields] = React.useState<VisualFieldRow[] | null>(() =>
    pendingVisualFields ?? outcomeSchemaToVisualFields(value, resultKind, allowedActions),
  )
  const lastEmittedRef = React.useRef<string>(JSON.stringify(value))
  const prevPendingPropRef = React.useRef<VisualFieldRow[] | null>(pendingVisualFields)
  const selfClearedPendingRef = React.useRef(false)

  React.useEffect(() => {
    const serialized = JSON.stringify(value)
    const schemaChanged = serialized !== lastEmittedRef.current
    const prevPending = prevPendingPropRef.current
    prevPendingPropRef.current = pendingVisualFields
    const wasSelfCleared = selfClearedPendingRef.current
    selfClearedPendingRef.current = false
    const pendingClearedExternally = prevPending !== null && pendingVisualFields === null && !wasSelfCleared

    if (schemaChanged || pendingClearedExternally) {
      lastEmittedRef.current = serialized
      setJsonParseError(null)
      setVisualFields(outcomeSchemaToVisualFields(value, resultKind, allowedActions))
      if (schemaChanged && pendingVisualFields !== null) {
        selfClearedPendingRef.current = true
        onPendingVisualFieldsChange(null)
      }
    }
  }, [value, resultKind, allowedActions, pendingVisualFields, onPendingVisualFieldsChange])

  const validationErrors = React.useMemo(
    () => {
      if (jsonParseError) return [jsonParseError]
      if (visualFields && !areVisualFieldNamesValid(visualFields, { requireNonEmpty: resultKind === 'proposal' })) {
        return [t('agent_orchestrator.errors.validation_failed', 'Validation failed')]
      }
      return validateOutcomeSchemaClient(value, resultKind, allowedActions)
    },
    [value, resultKind, allowedActions, jsonParseError, visualFields, t],
  )

  const emitSchema = (next: Record<string, unknown>) => {
    lastEmittedRef.current = JSON.stringify(next)
    setJsonParseError(null)
    onChange(next)
  }

  const handleVisualChange = (nextFields: VisualFieldRow[]) => {
    setVisualFields(nextFields)
    const valid = areVisualFieldNamesValid(nextFields, { requireNonEmpty: resultKind === 'proposal' })
    if (!valid) {
      selfClearedPendingRef.current = false
      onPendingVisualFieldsChange(nextFields)
      return
    }
    if (pendingVisualFields !== null) {
      selfClearedPendingRef.current = true
    }
    onPendingVisualFieldsChange(null)
    const objectSchema = visualFieldsToObjectSchema(nextFields)
    if (resultKind === 'proposal') {
      emitSchema(buildManagedProposalSchema(objectSchema, allowedActions))
    } else {
      emitSchema(objectSchema)
    }
  }

  const handleJsonChange = (raw: string) => {
    onJsonTextChange(raw)
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setJsonParseError(t('agent_orchestrator.authoring.outcome.jsonMustBeObject', 'OUTCOME schema must be a JSON object'))
        return
      }
      setJsonParseError(null)
      lastEmittedRef.current = JSON.stringify(parsed)
      setVisualFields(outcomeSchemaToVisualFields(parsed, resultKind, allowedActions))
      if (pendingVisualFields !== null) {
        selfClearedPendingRef.current = true
      }
      onPendingVisualFieldsChange(null)
      onChange(parsed as Record<string, unknown>, raw)
    } catch (err) {
      setJsonParseError(err instanceof Error ? err.message : t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON'))
    }
  }

  return (
    <div className="space-y-3" data-testid="outcome-schema-editor">
      {resultKind === 'proposal' ? (
        <Alert>
          <AlertTitle>{t('agent_orchestrator.authoring.outcome.proposalEnvelopeTitle', 'Managed proposal envelope')}</AlertTitle>
          <AlertDescription>
            {t(
              'agent_orchestrator.authoring.outcome.proposalEnvelopeDescription',
              'The outer { options[], rationale? } envelope and action type constraints are managed automatically. Define the typed payload fields below or inspect the full JSON Schema tab.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next === 'json' ? 'json' : next === 'full' ? 'full' : 'visual')}
      >
        <TabsList>
          <TabsTrigger value="visual" data-testid="outcome-tab-visual">
            {t('agent_orchestrator.authoring.outcome.visualTab', 'Visual Builder')}
          </TabsTrigger>
          <TabsTrigger value="json" data-testid="outcome-tab-json">
            {t('agent_orchestrator.authoring.outcome.jsonTab', 'JSON Schema')}
          </TabsTrigger>
          <TabsTrigger value="full" data-testid="outcome-tab-full">
            {t('agent_orchestrator.authoring.outcome.fullTab', 'Full contract')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="visual" className="pt-3">
          {visualFields ? (
            <VisualFieldBuilder fields={visualFields} onChange={handleVisualChange} disabled={disabled} />
          ) : (
            <Alert>
              <AlertTitle>{t('agent_orchestrator.authoring.outcome.jsonOnlyTitle', 'Advanced schema (JSON-only mode)')}</AlertTitle>
              <AlertDescription>
                {t(
                  'agent_orchestrator.authoring.outcome.jsonOnlyDescription',
                  'This schema uses constructs beyond the 2-level visual builder. Continue editing it safely in the JSON Schema tab — no fields have been altered.',
                )}
              </AlertDescription>
            </Alert>
          )}
        </TabsContent>

        <TabsContent value="json" className="pt-3">
          <Textarea
            value={jsonText}
            disabled={disabled}
            onChange={(e) => handleJsonChange(e.target.value)}
            rows={14}
            className="font-mono text-xs"
            data-testid="outcome-json-textarea"
            aria-label={t('agent_orchestrator.authoring.outcome.jsonTab', 'JSON Schema')}
          />
        </TabsContent>

        <TabsContent value="full" className="space-y-2 pt-3">
          <p className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.outcome.fullDescription', 'What the model is asked to return. Read-only.')}
          </p>
          <pre
            className="max-h-96 overflow-auto rounded-lg border border-border bg-muted/50 p-3 font-mono text-xs text-foreground"
            data-testid="outcome-full-contract"
          >
            {JSON.stringify(value, null, 2)}
          </pre>
        </TabsContent>
      </Tabs>

      {validationErrors.length > 0 ? (
        <Alert status="error" data-testid="outcome-schema-errors">
          <AlertTitle>{t('agent_orchestrator.authoring.outcome.validationErrorTitle', 'Schema validation errors')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4 text-xs">
              {validationErrors.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
