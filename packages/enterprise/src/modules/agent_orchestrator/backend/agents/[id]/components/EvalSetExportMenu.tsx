"use client"

import * as React from 'react'
import { ChevronDown, Download } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownList,
  DropdownTrigger,
} from '@open-mercato/ui/primitives/dropdown'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { filenameFromDisposition, saveBlob } from '../../../../components/downloadFile'
import { EVAL_SET_DOWNGRADED_HEADER, readDowngradedAssertionKeys } from '../../../../components/evalSetImport'

type ExportFormat = 'json' | 'yaml'

const EXPORT_FORMATS: ReadonlyArray<{ format: ExportFormat; labelKey: string }> = [
  { format: 'json', labelKey: 'agent_orchestrator.evalSets.export.json' },
  { format: 'yaml', labelKey: 'agent_orchestrator.evalSets.export.yaml' },
]

/**
 * Downloads the agent's current approved cases and enabled assertions as an
 * eval-set file (GET /eval-sets/current/export). The file carries decrypted
 * case inputs, so the caller renders this only with `eval.export`.
 */
export function EvalSetExportMenu({ agentId }: { agentId: string }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const [isDownloading, setIsDownloading] = React.useState(false)

  const download = React.useCallback(
    async (format: ExportFormat) => {
      setOpen(false)
      setIsDownloading(true)
      try {
        const params = new URLSearchParams({ agentDefinitionId: agentId, format, includeCaseVersions: 'true' })
        const call = await apiCall<Blob>(
          `/api/agent_orchestrator/eval-sets/current/export?${params.toString()}`,
          { headers: { 'x-om-forbidden-redirect': '0' } },
          { parse: (response) => (response.ok ? response.blob() : Promise.resolve(null)) },
        )
        if (!call.ok || !call.result) {
          flash(
            call.status === 422
              ? t('agent_orchestrator.evalSets.export.notExportable')
              : call.status === 403
                ? t('agent_orchestrator.evalSets.export.forbidden')
                : t('agent_orchestrator.evalSets.export.error'),
            'error',
          )
          return
        }
        saveBlob(
          call.result,
          filenameFromDisposition(call.response.headers.get('content-disposition'), `eval-set-${agentId}.${format}`),
        )
        const downgraded = readDowngradedAssertionKeys(call.response.headers.get(EVAL_SET_DOWNGRADED_HEADER))
        if (downgraded.length > 0) {
          flash(t('agent_orchestrator.evalSets.export.downgraded', { keys: downgraded.join(', ') }), 'warning')
        }
      } catch {
        flash(t('agent_orchestrator.evalSets.export.error'), 'error')
      } finally {
        setIsDownloading(false)
      }
    },
    [agentId, t],
  )

  return (
    <Dropdown open={open} onOpenChange={setOpen}>
      <DropdownTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={isDownloading} data-testid="eval-set-export-trigger">
          {isDownloading ? <Spinner className="size-4" /> : <Download className="size-4" />}
          {t('agent_orchestrator.evalSets.export.action')}
          <ChevronDown className="size-4" />
        </Button>
      </DropdownTrigger>
      <DropdownContent
        align="end"
        className="w-56"
        aria-label={t('agent_orchestrator.evalSets.export.action')}
        commandProps={{ label: t('agent_orchestrator.evalSets.export.action') }}
      >
        <DropdownList>
          {EXPORT_FORMATS.map((entry) => (
            <DropdownItem key={entry.format} value={entry.format} onSelect={() => void download(entry.format)}>
              {t(entry.labelKey)}
            </DropdownItem>
          ))}
        </DropdownList>
      </DropdownContent>
    </Dropdown>
  )
}

export default EvalSetExportMenu
