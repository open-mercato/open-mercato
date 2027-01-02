"use client"

import * as React from 'react'
import { FileText, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import { FileUploadArea } from '@open-mercato/ui/primitives/file-upload'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  evalSetImportFormatFromName,
  peekEvalSetAgentId,
  peekEvalSetFileOnlyFields,
  peekEvalSetMocks,
  readEvalSetImportResponse,
  type EvalSetImportIssue,
  type EvalSetImportOmitted,
} from '../../../../components/evalSetImport'

const EVAL_SET_FILE_ACCEPT = '.json,.yaml,.yml'

export type EvalSetImportDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentId: string
  onImported: () => void
}

type PickedFile = { name: string; text: string }

/**
 * Uploads an eval-set file (or pasted JSON/YAML) to POST /eval-sets/import,
 * which validates it and runs the undoable import command. The route imports
 * into whatever agent the file names, so the dialog refuses a file for another
 * agent before sending: the cases must land on the agent this page shows.
 */
export function EvalSetImportDialog({ open, onOpenChange, agentId, onImported }: EvalSetImportDialogProps) {
  const t = useT()
  const activeFileRead = React.useRef<Promise<string> | null>(null)
  const [reading, setReading] = React.useState(false)
  const [picked, setPicked] = React.useState<PickedFile | null>(null)
  const [pasted, setPasted] = React.useState('')
  const [approve, setApprove] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [issues, setIssues] = React.useState<EvalSetImportIssue[]>([])
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.agentDetail.evaluation.evalSetImport',
    blockedMessage: t('agent_orchestrator.evalSets.import.error'),
  })

  React.useEffect(() => {
    if (open) return
    activeFileRead.current = null
    setReading(false)
    setPicked(null)
    setPasted('')
    setApprove(false)
    setBusy(false)
    setIssues([])
    setErrorMessage(null)
  }, [open])

  const text = picked ? picked.text : pasted
  const format = evalSetImportFormatFromName(picked?.name)
  const fileOnlyFields = React.useMemo(() => peekEvalSetFileOnlyFields(text, format), [format, text])
  const hasFileOnlyFields = fileOnlyFields.fixtures.length > 0
  const mocksPreview = React.useMemo(() => peekEvalSetMocks(text, format), [format, text])
  const canSubmit = !busy && !reading && text.trim().length > 0

  const formatFileOnlyWarning = React.useCallback(
    (omitted: EvalSetImportOmitted): string =>
      t('agent_orchestrator.evalSets.import.fileOnlyFixturesWarning', { count: omitted.fixtures.length }),
    [t],
  )

  const onFilesSelected = React.useCallback(
    (files: File[]) => {
      const file = files[0]
      if (!file) return
      setIssues([])
      setErrorMessage(null)
      const read = file.text()
      activeFileRead.current = read
      setReading(true)
      void read.then(
        (content) => {
          if (activeFileRead.current !== read) return
          setPicked({ name: file.name, text: content })
        },
        () => {
          if (activeFileRead.current !== read) return
          setErrorMessage(t('agent_orchestrator.evalSets.import.readError'))
        },
      ).finally(() => {
        if (activeFileRead.current !== read) return
        activeFileRead.current = null
        setReading(false)
      })
    },
    [t],
  )

  const submit = React.useCallback(async () => {
    if (!canSubmit || activeFileRead.current) return
    setIssues([])
    const format = evalSetImportFormatFromName(picked?.name)
    const fileAgentId = peekEvalSetAgentId(text, format)
    if (fileAgentId !== null && fileAgentId !== agentId) {
      setErrorMessage(t('agent_orchestrator.evalSets.import.otherAgent', { fileAgentId, agentId }))
      return
    }
    setBusy(true)
    setErrorMessage(null)
    try {
      const call = await runMutation({
        operation: () =>
          apiCall<Record<string, unknown>>('/api/agent_orchestrator/eval-sets/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-om-forbidden-redirect': '0' },
            body: JSON.stringify({ text, format, approve }),
          }),
        context: { retryLastMutation },
      })
      const outcome = readEvalSetImportResponse(call.status, call.result)
      if (outcome.kind === 'imported') {
        const summaryMessage = t('agent_orchestrator.evalSets.import.success', {
          createdCases: outcome.created.cases,
          updatedCases: outcome.updated.cases,
          unchangedCases: outcome.unchanged.cases,
          createdAssertions: outcome.created.assertions,
          updatedAssertions: outcome.updated.assertions,
        })
        const kept = outcome.warnings?.find((warning) => warning.code === 'mocks_kept')
        const notes = [
          ...(outcome.omitted ? [formatFileOnlyWarning(outcome.omitted)] : []),
          ...(kept ? [t('agent_orchestrator.evalSets.import.mocksKept', { caseKeys: kept.caseKeys.join(', ') })] : []),
        ]
        flash([summaryMessage, ...notes].join(' '), outcome.omitted ? 'warning' : 'success')
        onImported()
        onOpenChange(false)
        return
      }
      if (outcome.kind === 'conflict') {
        setErrorMessage(t('agent_orchestrator.evalSets.import.conflict', { caseKeys: outcome.caseKeys.join(', ') }))
        return
      }
      if (outcome.kind === 'invalid') {
        setIssues(outcome.issues)
        setErrorMessage(t('agent_orchestrator.evalSets.import.invalid'))
        return
      }
      if (outcome.kind === 'contentForbidden') {
        setErrorMessage(t('agent_orchestrator.evalSets.import.contentForbidden'))
        return
      }
      setErrorMessage(
        outcome.kind === 'tooLarge'
          ? t('agent_orchestrator.evalSets.import.tooLarge')
          : outcome.kind === 'forbidden'
            ? t('agent_orchestrator.evalSets.import.forbidden')
            : t('agent_orchestrator.evalSets.import.error'),
      )
    } catch {
      setErrorMessage(t('agent_orchestrator.evalSets.import.error'))
    } finally {
      setBusy(false)
    }
  }, [agentId, approve, canSubmit, formatFileOnlyWarning, onImported, onOpenChange, picked, retryLastMutation, runMutation, t, text])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
      <DialogContent
        className="sm:max-w-xl"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void submit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('agent_orchestrator.evalSets.import.title')}</DialogTitle>
          <DialogDescription>{t('agent_orchestrator.evalSets.import.description')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {picked ? (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
              <FileText className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-medium text-foreground" data-testid="eval-set-import-file-name">
                {picked.name}
              </span>
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('agent_orchestrator.evalSets.import.removeFile')}
                onClick={() => setPicked(null)}
                disabled={busy}
              >
                <X className="size-4" />
              </IconButton>
            </div>
          ) : (
            <>
              <FileUploadArea
                className="w-full"
                accept={EVAL_SET_FILE_ACCEPT}
                multiple={false}
                disabled={busy}
                onFilesSelected={onFilesSelected}
                heading={t('agent_orchestrator.evalSets.import.dropHeading')}
                description={t('agent_orchestrator.evalSets.import.dropDescription')}
                browseLabel={t('agent_orchestrator.evalSets.import.browse')}
              />
              <Textarea
                value={pasted}
                onChange={(event) => setPasted(event.target.value)}
                placeholder={t('agent_orchestrator.evalSets.import.pastePlaceholder')}
                aria-label={t('agent_orchestrator.evalSets.import.pasteLabel')}
                rows={6}
                className="font-mono text-xs"
                disabled={busy}
              />
            </>
          )}
          <CheckboxField
            checked={approve}
            onCheckedChange={(value) => setApprove(value === true)}
            label={t('agent_orchestrator.evalSets.import.approve')}
            description={t('agent_orchestrator.evalSets.import.approveHint')}
            disabled={busy}
          />
          {mocksPreview.length > 0 ? (
            <Alert status="information" style="light" size="sm" data-testid="eval-set-import-mocks">
              <AlertTitle>
                {t('agent_orchestrator.evalSets.import.mocksPreview', {
                  caseCount: mocksPreview.length,
                  mockCount: mocksPreview.reduce((total, entry) => total + entry.tools.length, 0),
                })}
              </AlertTitle>
              <AlertDescription>
                <ul className="mt-1 max-h-32 space-y-1 overflow-auto">
                  {mocksPreview.map((entry, index) => (
                    <li key={`${entry.caseKey}-${index}`} className="text-xs">
                      <span className="font-mono">{entry.caseKey}</span>: {entry.tools.join(', ')}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          {hasFileOnlyFields ? (
            <Alert status="warning" style="light" size="sm" data-testid="eval-set-import-warning">
              <AlertTitle>{t('agent_orchestrator.evalSets.import.fileOnlyWarningTitle')}</AlertTitle>
              <AlertDescription>{formatFileOnlyWarning(fileOnlyFields)}</AlertDescription>
            </Alert>
          ) : null}
          {errorMessage ? (
            <Alert status="error" style="light" size="sm" data-testid="eval-set-import-error">
              <AlertTitle>{errorMessage}</AlertTitle>
              {issues.length > 0 ? (
                <AlertDescription>
                  <ul className="mt-1 max-h-40 space-y-1 overflow-auto">
                    {issues.map((issue, index) => (
                      <li key={`${issue.path}-${index}`} className="text-xs">
                        <span className="font-mono">{issue.path || '.'}</span>
                        {issue.code ? <span className="font-mono text-muted-foreground"> [{issue.code}]</span> : null}
                        {issue.message ? <span>: {issue.message}</span> : null}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              ) : null}
            </Alert>
          ) : null}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              <KbdShortcut keys={['⌘', 'Enter']} />
            </span>
            <Button type="button" variant="outline" className="ml-auto" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('agent_orchestrator.evalSets.import.cancel')}
            </Button>
            <Button type="button" onClick={() => void submit()} disabled={!canSubmit} data-testid="eval-set-import-submit">
              {t('agent_orchestrator.evalSets.import.submit')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default EvalSetImportDialog
