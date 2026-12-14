'use client'

import * as React from 'react'
import { Copy, Download } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'

type PortalRecoveryCodesProps = {
  codes: string[]
  acknowledged?: boolean
  onAcknowledgedChange?: (acknowledged: boolean) => void
}

const RECOVERY_CODES_FILE_NAME = 'recovery-codes.txt'

export default function PortalRecoveryCodes({ codes, acknowledged, onAcknowledgedChange }: PortalRecoveryCodesProps) {
  const t = useT()
  const [copied, setCopied] = React.useState(false)
  const joinedCodes = React.useMemo(() => codes.join('\n'), [codes])

  const copyCodes = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(joinedCodes)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }, [joinedCodes])

  const downloadCodes = React.useCallback(() => {
    const blob = new Blob([joinedCodes], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = RECOVERY_CODES_FILE_NAME
    anchor.click()
    URL.revokeObjectURL(url)
  }, [joinedCodes])

  return (
    <section className="flex flex-col gap-4" data-testid="portal-mfa-recovery-codes">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold">{t('security.portal.recovery.title', 'Save your recovery codes')}</h3>
        <p className="text-sm text-muted-foreground">
          {t('security.portal.recovery.description', 'If you lose access to your authenticator, you can sign in with one of these codes. Each code works once and will not be shown again.')}
        </p>
      </div>
      <ul className="grid gap-2 rounded-md border border-border bg-muted p-3 sm:grid-cols-2">
        {codes.map((code) => (
          <li key={code} className="font-mono text-sm">{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => { void copyCodes() }}>
          <Copy className="size-4" aria-hidden="true" />
          {copied ? t('security.portal.recovery.copied', 'Copied') : t('security.portal.recovery.copy', 'Copy')}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={downloadCodes}>
          <Download className="size-4" aria-hidden="true" />
          {t('security.portal.recovery.download', 'Download .txt')}
        </Button>
      </div>
      {onAcknowledgedChange ? (
        <CheckboxField
          id="portal-mfa-recovery-ack"
          checked={acknowledged === true}
          onCheckedChange={(checked) => onAcknowledgedChange(checked === true)}
          label={t('security.portal.recovery.acknowledge', 'I have saved these codes somewhere safe')}
        />
      ) : null}
    </section>
  )
}
