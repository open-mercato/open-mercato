'use client'

import * as React from 'react'
import { Lock } from 'lucide-react'
import type { FieldAccessLevel } from '@open-mercato/shared/lib/access/types'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ComponentReplacementHandles } from '@open-mercato/shared/modules/widgets/component-registry'
import { SimpleTooltip } from '../../primitives/tooltip'
import { useRegisteredComponent } from '../injection/useRegisteredComponent'

export type FieldAccessLockIconProps = {
  entityId?: string
  recordId?: string
  field?: string
  level: FieldAccessLevel
}

export const FIELD_ACCESS_LOCK_HANDLE = ComponentReplacementHandles.section('record-access', 'field-lock')

export function FieldAccessLockIconBase({ level }: FieldAccessLockIconProps) {
  const t = useT()
  const label = level === 'masked'
    ? t('ui.recordAccess.field.masked', 'This value is masked and cannot be edited')
    : t('ui.recordAccess.field.readOnly', 'You can view this field but not edit it')
  return (
    <SimpleTooltip content={label}>
      <span
        role="img"
        tabIndex={0}
        aria-label={label}
        data-record-access-lock={level}
        className="inline-flex items-center text-muted-foreground"
      >
        <Lock className="size-3.5" aria-hidden="true" />
      </span>
    </SimpleTooltip>
  )
}

export function FieldAccessLockIcon(props: FieldAccessLockIconProps) {
  const Renderer = useRegisteredComponent<FieldAccessLockIconProps>(FIELD_ACCESS_LOCK_HANDLE, FieldAccessLockIconBase)
  return <Renderer {...props} />
}

export default FieldAccessLockIcon
