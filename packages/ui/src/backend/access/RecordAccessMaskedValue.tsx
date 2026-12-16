'use client'

import * as React from 'react'
import type { FieldAccessLevel } from '@open-mercato/shared/lib/access/types'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import { useRegisteredComponent } from '../injection/useRegisteredComponent'

export type RecordAccessMaskedValueProps = {
  entityId?: string
  recordId?: string
  field?: string
  level?: FieldAccessLevel
  value?: unknown
}

export const RECORD_ACCESS_MASKED_VALUE_HANDLE = ComponentReplacementHandles.section('record-access', 'masked-value')

export function RecordAccessMaskedValueBase() {
  const t = useT()
  const label = t('ui.recordAccess.cell.masked', 'Value not available')
  return (
    <span role="img" aria-label={label} title={label} data-record-access-masked="" className="text-muted-foreground">
      <span aria-hidden="true">•••</span>
    </span>
  )
}

export function RecordAccessMaskedValue(props: RecordAccessMaskedValueProps) {
  const Renderer = useRegisteredComponent<RecordAccessMaskedValueProps>(RECORD_ACCESS_MASKED_VALUE_HANDLE, RecordAccessMaskedValueBase)
  return <Renderer {...props} />
}

export default RecordAccessMaskedValue
