'use client'

import * as React from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'

const CONTACTS_IMPORT_HREF = '/backend/channel_ms365/contacts-import'

export default function ContactsImportButtonWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  return (
    <Button asChild variant="outline">
      <Link href={CONTACTS_IMPORT_HREF} data-testid="channel-ms365-contacts-import-button">
        <Download aria-hidden="true" />
        {t('channel_ms365.contactsImport.toolbarButton', 'Import from Outlook')}
      </Link>
    </Button>
  )
}
