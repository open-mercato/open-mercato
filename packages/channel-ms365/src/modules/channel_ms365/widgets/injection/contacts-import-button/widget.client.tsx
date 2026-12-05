'use client'

import * as React from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { fetchContactsSummary } from '../../../backend/channel_ms365/contacts-import/api'
import { CONTACTS_IMPORT_PAGE_PATH } from '../../../backend/channel_ms365/contacts-import/types'
import { reportContactsImportUiError } from '../../../backend/channel_ms365/contacts-import/uiErrors'

export default function ContactsImportButtonWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const [visible, setVisible] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    fetchContactsSummary()
      .then((summary) => {
        if (!cancelled) setVisible(summary.contactsImportEnabled === true || summary.canConfigure === true)
      })
      .catch((error: unknown) => {
        if (!cancelled) setVisible(false)
        reportContactsImportUiError(error, 'summary_load')
      })
    return () => { cancelled = true }
  }, [])

  if (!visible) return null
  return (
    <Button asChild variant="outline">
      <Link href={CONTACTS_IMPORT_PAGE_PATH} data-testid="channel-ms365-contacts-import-button">
        <Download aria-hidden="true" />
        {t('channel_ms365.contactsImport.toolbarButton', 'Import from Outlook')}
      </Link>
    </Button>
  )
}
