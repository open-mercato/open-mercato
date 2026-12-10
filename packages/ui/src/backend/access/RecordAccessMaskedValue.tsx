'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export function RecordAccessMaskedValue() {
  const t = useT()
  const label = t('ui.recordAccess.cell.masked', 'Value not available')
  return (
    <span role="img" aria-label={label} title={label} data-record-access-masked="" className="text-muted-foreground">
      <span aria-hidden="true">•••</span>
    </span>
  )
}

export default RecordAccessMaskedValue
