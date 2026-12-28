'use client'
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { registerOrganizationSwitchGuard } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useConfirmDialog } from './confirm-dialog'
import {
  getRunningClientBulkOperations,
  stopRunningClientBulkOperations,
} from './utils/clientBulkOperation'

/**
 * Asks before an organization switch while a client-side bulk run is still processing rows.
 * Confirming stops every running run before its next row once every guard has allowed the switch;
 * the switch is never blocked. Mounted once by the backend shell, outside the remounted page content.
 */
export function ClientBulkOperationSwitchGuard() {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  React.useEffect(() => {
    return registerOrganizationSwitchGuard(async () => {
      const running = getRunningClientBulkOperations()
      if (running.length === 0) return true
      const onlyDeletes = running.every((operation) => operation.kind === 'delete')
      const confirmed = await confirm({
        title: onlyDeletes
          ? t('ui.bulkOperations.organizationSwitch.deleteTitle', 'Stop deleting and switch organization?')
          : t('ui.bulkOperations.organizationSwitch.title', 'Stop the running operation and switch organization?'),
        description: onlyDeletes
          ? t('ui.bulkOperations.organizationSwitch.deleteDescription', 'Records already deleted stay deleted. The remaining ones will not be deleted.')
          : t('ui.bulkOperations.organizationSwitch.description', 'Records already processed stay processed. The remaining ones will not be processed.'),
        confirmText: t('ui.bulkOperations.organizationSwitch.stopAndSwitch', 'Stop and switch'),
        cancelText: onlyDeletes
          ? t('ui.bulkOperations.organizationSwitch.keepDeleting', 'Keep deleting')
          : t('ui.bulkOperations.organizationSwitch.keepRunning', 'Keep running'),
        variant: 'warning',
      })
      if (!confirmed) return getRunningClientBulkOperations().length === 0
      return { allow: true, onConfirmed: stopRunningClientBulkOperations }
    }, { priority: 0 })
  }, [confirm, t])

  return <>{ConfirmDialogElement}</>
}
