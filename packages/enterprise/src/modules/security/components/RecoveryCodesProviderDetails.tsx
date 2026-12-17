'use client'

import * as React from 'react'
import { ClipboardCopy, Download, Loader2, Printer } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { useMfaStatus } from './hooks/useMfaStatus'

export default function RecoveryCodesProviderDetails() {
  const t = useT()
  const { saving, recoveryCodes, regenerateRecoveryCodes } = useMfaStatus()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const joinedCodes = React.useMemo(() => recoveryCodes.join('\n'), [recoveryCodes])
  const generateTitle = t('security.profile.mfa.recovery.generateTitle', 'Generate new codes')

  const handleGenerate = React.useCallback(async () => {
    const accepted = await confirm({
      title: t('security.profile.mfa.recovery.generateConfirmTitle', 'Generate new recovery codes?'),
      text: t(
        'security.profile.mfa.recovery.generateDescription',
        "When you generate new recovery codes, your old codes won't work anymore.",
      ),
      variant: 'warning',
      confirmText: t('security.profile.mfa.recovery.generate', 'Generate'),
      cancelText: t('ui.actions.cancel', 'Cancel'),
    })
    if (!accepted) return
    try {
      await regenerateRecoveryCodes()
      flash(t('security.profile.mfa.recovery.regenerated', 'Recovery codes regenerated.'), 'success')
    } catch (error) {
      flash(error instanceof Error ? error.message : t('security.api.errors.mfaRequestFailed'), 'error')
    }
  }, [confirm, regenerateRecoveryCodes, t])

  const handleCopy = React.useCallback(async () => {
    if (!joinedCodes) return
    try {
      await navigator.clipboard.writeText(joinedCodes)
      flash(t('security.profile.mfa.recovery.copySuccess', 'Recovery codes copied.'), 'success')
    } catch {
      flash(t('security.profile.mfa.recovery.copyError', 'Unable to copy recovery codes.'), 'error')
    }
  }, [joinedCodes, t])

  const handleDownload = React.useCallback(() => {
    if (!joinedCodes) return
    const blob = new Blob([joinedCodes], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'open-mercato-recovery-codes.txt'
    anchor.click()
    URL.revokeObjectURL(url)
  }, [joinedCodes])

  const handlePrint = React.useCallback(() => {
    if (!joinedCodes) return
    const printWindow = window.open('', '_blank', 'noopener,noreferrer')
    if (!printWindow) return
    printWindow.document.write(`<pre>${joinedCodes}</pre>`)
    printWindow.document.close()
    printWindow.focus()
    printWindow.print()
    printWindow.close()
  }, [joinedCodes])

  const hasCodes = recoveryCodes.length > 0

  return (
    <>
      <Section
        title={hasCodes ? t('security.profile.mfa.recovery.newCodesTitle', 'New codes') : generateTitle}
        icon={hasCodes ? 'key-round' : 'refresh-cw'}
        headerTrailing={(
          <Button
            type="button"
            variant={hasCodes ? 'outline' : 'default'}
            size="sm"
            className="font-normal"
            aria-label={generateTitle}
            disabled={saving}
            onClick={() => void handleGenerate()}
          >
            {saving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {t('security.profile.mfa.recovery.generate', 'Generate')}
          </Button>
        )}
        footerNote={hasCodes ? t('security.profile.mfa.recovery.shownOnce', 'These codes are shown only once.') : undefined}
        footer={hasCodes ? (
          <>
            <Button type="button" variant="outline" size="sm" className="font-normal" onClick={handleDownload}>
              <Download className="size-4" aria-hidden="true" />
              {t('security.profile.mfa.recovery.downloadAction', 'Download')}
            </Button>
            <Button type="button" variant="outline" size="sm" className="font-normal" onClick={handlePrint}>
              <Printer className="size-4" aria-hidden="true" />
              {t('security.profile.mfa.recovery.print', 'Print')}
            </Button>
            <Button type="button" variant="outline" size="sm" className="font-normal" onClick={() => void handleCopy()}>
              <ClipboardCopy className="size-4" aria-hidden="true" />
              {t('security.profile.mfa.recovery.copyAction', 'Copy')}
            </Button>
          </>
        ) : undefined}
      >
        {hasCodes ? (
          <ul className="grid grid-cols-2 gap-x-6 gap-y-2 pl-6">
            {recoveryCodes.map((code) => (
              <li key={code} className="font-mono text-sm leading-5 text-foreground">{code}</li>
            ))}
          </ul>
        ) : null}
      </Section>
      {ConfirmDialogElement}
    </>
  )
}
