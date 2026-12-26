"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Radio, RadioGroup } from '@open-mercato/ui/primitives/radio'
import { PROJECT_COLORS } from './colors'

export type ColorPickerProps = {
  value: string | null | undefined
  onChange: (value: string | null) => void
  allowReset?: boolean
  resetLabel?: string
  id?: string
  disabled?: boolean
}

export function ColorPicker({
  value,
  onChange,
  allowReset = true,
  resetLabel,
  id,
  disabled = false,
}: ColorPickerProps) {
  const t = useT()
  const auto = resetLabel ?? t('staff.timesheets.projects.form.colorAuto', 'Auto')
  return (
    <RadioGroup
      id={id}
      aria-label={t('staff.timesheets.projects.form.color', 'Project color')}
      className="flex-row flex-wrap items-center"
      value={value ?? 'auto'}
      onValueChange={key => onChange(key === 'auto' ? null : key)}
      disabled={disabled}
    >
      {PROJECT_COLORS.map(color => (
        <Radio
          key={color.key}
          value={color.key}
          title={color.key}
          aria-label={color.key}
          className="size-6 data-[state=checked]:ring-2 data-[state=checked]:ring-ring data-[state=checked]:ring-offset-2"
          style={{ backgroundColor: color.hex }}
        />
      ))}
      {allowReset ? (
        <label className="inline-flex items-center gap-2 text-xs">
          <Radio value="auto" aria-label={auto} />
          {auto}
        </label>
      ) : null}
    </RadioGroup>
  )
}
