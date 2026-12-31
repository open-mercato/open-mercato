"use client"

import * as React from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { isSecretKey } from '../../../../lib/trace/redactToolSummary'
import {
  buildMocksFromDraft,
  createMockRow,
  draftHasSecretKey,
  draftToolNames,
  retargetMockRow,
  switchMocksMode,
  type MockRowDraft,
  type MocksDraft,
  type MocksDraftError,
} from '../../../../lib/eval/caseMocksDraft'
import type { StoredCaseMocks } from '../../../../lib/eval/caseMocks'

const KEY = 'agent_orchestrator.evalCases.mocks'

/** The tools a run of this agent may call; null when they cannot be read (e.g. 403). */
function useEffectiveTools(agentId: string): string[] | null {
  const [tools, setTools] = React.useState<string[] | null>(null)
  React.useEffect(() => {
    let cancelled = false
    setTools(null)
    if (!agentId) return
    void apiCall<{ effectiveTools?: unknown }>(
      `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}`,
      { headers: { 'x-om-forbidden-redirect': '0' } },
      { fallback: {} },
    ).then((call) => {
      if (cancelled) return
      const list = call.ok ? call.result?.effectiveTools : null
      setTools(Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : null)
    }).catch(() => {
      if (!cancelled) setTools(null)
    })
    return () => { cancelled = true }
  }, [agentId])
  return tools
}

export type EvalCaseMocksEditorProps = {
  value: MocksDraft
  onChange: (next: MocksDraft) => void
  agentId: string
  /** Show validation errors, after the author tried to save. */
  showErrors?: boolean
  /** The case is approved, so a mocks change returns it to draft. */
  approved?: boolean
  disabled?: boolean
}

export function EvalCaseMocksEditor({ value, onChange, agentId, showErrors, approved, disabled }: EvalCaseMocksEditorProps) {
  const t = useT()
  const effectiveTools = useEffectiveTools(agentId)
  const [openRows, setOpenRows] = React.useState<Record<string, boolean>>({})
  const [switchErrors, setSwitchErrors] = React.useState<MocksDraftError[]>([])
  const fieldId = React.useId()

  const result = buildMocksFromDraft(value)
  const errors = [...switchErrors, ...(showErrors && !result.ok ? result.errors : [])]
  const mockedTools = draftToolNames(value)
  const unmockedTools = (effectiveTools ?? []).filter((tool) => !mockedTools.includes(tool))
  const errorText = (error: MocksDraftError) => t(`${KEY}.errors.${error.code}`)

  const change = (next: MocksDraft) => {
    setSwitchErrors([])
    onChange(next)
  }
  const rows = value.mode === 'visual' ? value.rows : []
  const updateRow = (rowKey: string, patch: Partial<MockRowDraft>) =>
    change({ mode: 'visual', rows: rows.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)) })
  const changeTool = (rowKey: string, tool: string) =>
    change({ mode: 'visual', rows: rows.map((row) => (row.rowKey === rowKey ? retargetMockRow(row, tool) : row)) })
  const moveRow = (index: number, offset: -1 | 1) => {
    const next = [...rows]
    const [row] = next.splice(index, 1)
    next.splice(index + offset, 0, row)
    change({ mode: 'visual', rows: next })
  }
  const addRow = () => {
    const row = createMockRow()
    setOpenRows((open) => ({ ...open, [row.rowKey]: true }))
    change({ mode: 'visual', rows: [...rows, row] })
  }
  const changeMode = (mode: string) => {
    const switched = switchMocksMode(value, mode === 'json' ? 'json' : 'visual')
    if (switched.ok) change(switched.draft)
    else setSwitchErrors(switched.errors)
  }

  const rowErrors = (index: number, field: string) =>
    errors
      .filter((error) => error.path === `tools.${index}.${field}`)
      .map((error, position) => (
        <p key={`${error.code}-${position}`} className="text-xs text-status-error-text">{errorText(error)}</p>
      ))
  const generalErrors = errors.filter((error) => value.mode === 'json' || !/^tools\.\d+\./.test(error.path))

  return (
    <div className="space-y-3" data-testid="eval-case-mocks-editor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t(`${KEY}.hint`)}</p>
        <SegmentedControl size="sm" value={value.mode} onValueChange={changeMode} aria-label={t(`${KEY}.mode.label`)}>
          <SegmentedControlItem value="visual">{t(`${KEY}.mode.visual`)}</SegmentedControlItem>
          <SegmentedControlItem value="json">{t(`${KEY}.mode.json`)}</SegmentedControlItem>
        </SegmentedControl>
      </div>

      {approved ? (
        <Alert status="warning" style="light" size="sm">
          <AlertDescription>{t(`${KEY}.approvedNotice`)}</AlertDescription>
        </Alert>
      ) : null}
      {draftHasSecretKey(value, isSecretKey) ? (
        <Alert status="warning" style="light" size="sm" data-testid="eval-case-mocks-secret-warning">
          <AlertDescription>{t(`${KEY}.secretWarning`)}</AlertDescription>
        </Alert>
      ) : null}
      {mockedTools.length > 0 && effectiveTools ? (
        <Alert status="information" style="light" size="sm" data-testid="eval-case-mocks-unmocked">
          <AlertDescription>
            {unmockedTools.length > 0
              ? t(`${KEY}.unmocked`, { tools: unmockedTools.join(', ') })
              : t(`${KEY}.allMocked`)}
          </AlertDescription>
        </Alert>
      ) : null}
      {generalErrors.length > 0 ? (
        <Alert status="error" style="light" size="sm">
          <AlertDescription>
            {generalErrors.map((error, position) => (
              <span key={`${error.path}-${position}`} className="block">
                {error.path ? <span className="font-mono">{error.path}: </span> : null}
                {errorText(error)}
              </span>
            ))}
          </AlertDescription>
        </Alert>
      ) : null}

      {value.mode === 'json' ? (
        <Textarea
          value={value.text}
          onChange={(event) => change({ mode: 'json', text: event.target.value })}
          aria-label={t(`${KEY}.mode.json`)}
          rows={12}
          className="font-mono text-xs"
          disabled={disabled}
          data-testid="eval-case-mocks-json"
        />
      ) : (
        <>
          {rows.length === 0 ? <p className="text-sm text-muted-foreground">{t(`${KEY}.empty`)}</p> : null}
          {rows.map((row, index) => {
            const open = openRows[row.rowKey] === true || errors.some((error) => error.path.startsWith(`tools.${index}.`))
            const inputId = `${fieldId}-${row.rowKey}`
            return (
              <div key={row.rowKey} className="space-y-3 rounded-lg border border-border p-3" data-testid="eval-case-mock-row">
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-w-0 flex-1 justify-start"
                    aria-expanded={open}
                    onClick={() => setOpenRows((state) => ({ ...state, [row.rowKey]: !open }))}
                  >
                    {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                    <span className="truncate font-mono text-xs">{row.tool || t(`${KEY}.newMock`)}</span>
                  </Button>
                  <IconButton type="button" variant="ghost" size="sm" aria-label={t(`${KEY}.moveUp`)} disabled={disabled || index === 0} onClick={() => moveRow(index, -1)}>
                    <ArrowUp className="size-4" />
                  </IconButton>
                  <IconButton type="button" variant="ghost" size="sm" aria-label={t(`${KEY}.moveDown`)} disabled={disabled || index === rows.length - 1} onClick={() => moveRow(index, 1)}>
                    <ArrowDown className="size-4" />
                  </IconButton>
                  <IconButton type="button" variant="ghost" size="sm" aria-label={t(`${KEY}.remove`)} disabled={disabled} onClick={() => change({ mode: 'visual', rows: rows.filter((entry) => entry.rowKey !== row.rowKey) })}>
                    <Trash2 className="size-4" />
                  </IconButton>
                </div>
                {open ? (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <Label htmlFor={`${inputId}-tool`}>{t(`${KEY}.tool`)}</Label>
                      {effectiveTools ? (
                        // ComboboxInput reports typed text only on blur or Enter, later than a Save click reads it.
                        <div onInput={(event) => changeTool(row.rowKey, (event.target as HTMLInputElement).value)}>
                          <ComboboxInput
                            id={`${inputId}-tool`}
                            value={row.tool}
                            onChange={(tool) => changeTool(row.rowKey, tool)}
                            suggestions={effectiveTools}
                            allowCustomValues
                            disabled={disabled}
                          />
                        </div>
                      ) : (
                        <Input id={`${inputId}-tool`} value={row.tool} onChange={(event) => changeTool(row.rowKey, event.target.value)} disabled={disabled} />
                      )}
                      {effectiveTools && row.tool && !effectiveTools.includes(row.tool) ? (
                        <p className="text-xs text-muted-foreground">{t(`${KEY}.undeclaredTool`)}</p>
                      ) : null}
                      {rowErrors(index, 'tool')}
                      {rowErrors(index, 'id')}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${inputId}-match`}>{t(`${KEY}.match`)}</Label>
                      <Select value={row.match} onValueChange={(match) => updateRow(row.rowKey, { match: match as MockRowDraft['match'] })} disabled={disabled}>
                        <SelectTrigger id={`${inputId}-match`}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {(['strict', 'ordered', 'any'] as const).map((match) => (
                            <SelectItem key={match} value={match}>{t(`${KEY}.matchOption.${match}`)}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {row.match === 'strict' ? (
                      <div className="space-y-1">
                        <Label htmlFor={`${inputId}-args`}>{t(`${KEY}.args`)}</Label>
                        <Textarea id={`${inputId}-args`} value={row.argsText} onChange={(event) => updateRow(row.rowKey, { argsText: event.target.value })} rows={3} className="font-mono text-xs" disabled={disabled} />
                        {rowErrors(index, 'args')}
                      </div>
                    ) : null}
                    <div className="space-y-1">
                      <SegmentedControl size="sm" value={row.resultType} onValueChange={(resultType) => updateRow(row.rowKey, { resultType: resultType === 'error' ? 'error' : 'output' })} aria-label={t(`${KEY}.result`)}>
                        <SegmentedControlItem value="output">{t(`${KEY}.output`)}</SegmentedControlItem>
                        <SegmentedControlItem value="error">{t(`${KEY}.error`)}</SegmentedControlItem>
                      </SegmentedControl>
                      {row.resultType === 'output' ? (
                        <Textarea aria-label={t(`${KEY}.output`)} value={row.outputText} onChange={(event) => updateRow(row.rowKey, { outputText: event.target.value })} rows={4} className="font-mono text-xs" disabled={disabled} />
                      ) : (
                        <Input aria-label={t(`${KEY}.error`)} value={row.errorText} onChange={(event) => updateRow(row.rowKey, { errorText: event.target.value })} disabled={disabled} />
                      )}
                      {rowErrors(index, 'output')}
                      {rowErrors(index, 'error')}
                    </div>
                    <CheckboxField
                      checked={row.required}
                      onCheckedChange={(required) => updateRow(row.rowKey, { required: required === true })}
                      label={t(`${KEY}.required`)}
                      description={t(`${KEY}.requiredHint`)}
                      disabled={disabled}
                    />
                  </div>
                ) : null}
              </div>
            )
          })}
          <Button type="button" variant="outline" size="sm" onClick={addRow} disabled={disabled}>
            <Plus className="size-4" />
            {t(`${KEY}.add`)}
          </Button>
        </>
      )}
    </div>
  )
}

export default EvalCaseMocksEditor

/** Read-only listing of a case's stored mocks. */
export function EvalCaseMocksSummary({ mocks }: { mocks: StoredCaseMocks | null }) {
  const t = useT()
  if (!mocks || mocks.tools.length === 0) {
    return <p className="text-sm text-muted-foreground">{t(`${KEY}.none`)}</p>
  }
  return (
    <ul className="space-y-2" data-testid="eval-case-mocks-summary">
      {mocks.tools.map((mock) => (
        <li key={mock.id} className="space-y-2 rounded-lg border border-border px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-xs text-foreground">{mock.tool}</span>
            <span className="text-xs text-muted-foreground">{t(`${KEY}.matchOption.${mock.match}`)}</span>
            {mock.required ? <span className="text-xs text-muted-foreground">· {t(`${KEY}.required`)}</span> : null}
          </div>
          {mock.args !== undefined ? (
            <div>
              <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t(`${KEY}.args`)}</p>
              <pre className="max-h-40 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-xs">{JSON.stringify(mock.args, null, 2)}</pre>
            </div>
          ) : null}
          <div>
            <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t(mock.error !== undefined ? `${KEY}.error` : `${KEY}.output`)}
            </p>
            <pre className="max-h-40 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-xs">
              {mock.error !== undefined ? mock.error : JSON.stringify(mock.output, null, 2)}
            </pre>
          </div>
        </li>
      ))}
    </ul>
  )
}
