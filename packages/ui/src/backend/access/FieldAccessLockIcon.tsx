'use client'

import * as React from 'react'
import { Lock } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { SimpleTooltip } from '../../primitives/tooltip'

export type FieldAccessLockIconProps = {
  level: 'read_only' | 'masked'
}

export function FieldAccessLockIcon({ level }: FieldAccessLockIconProps) {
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

export default FieldAccessLockIcon
