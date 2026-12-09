'use client'

import * as React from 'react'
import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { useLocale } from '@open-mercato/shared/lib/i18n/context'
import { resolveLocaleNumberSeparators } from '@open-mercato/shared/lib/number'
import { Input, type InputProps } from '@open-mercato/ui/primitives/input'

type PromotionDecimalInputProps = Omit<InputProps, 'value' | 'defaultValue' | 'onChange' | 'type' | 'inputMode'> & {
  value: unknown
  onChange: (value: string) => void
}

export const PromotionDecimalInput = React.forwardRef<HTMLInputElement, PromotionDecimalInputProps>(
  function PromotionDecimalInput({ value, onChange, onFocus, onBlur, ...props }, ref) {
    const locale = useLocale()
    const serializedValue = React.useMemo(() => {
      const raw = value == null ? '' : String(value)
      if (!isDecimalInput(raw)) return raw
      const { decimal } = resolveLocaleNumberSeparators(locale)
      return decimal === '.' ? raw : raw.replace('.', decimal)
    }, [locale, value])
    const [draft, setDraft] = React.useState(serializedValue)
    const focused = React.useRef(false)

    React.useEffect(() => {
      if (!focused.current) setDraft(serializedValue)
    }, [serializedValue])

    return (
      <Input
        {...props}
        ref={ref}
        type="text"
        inputMode="decimal"
        value={draft}
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          onChange(next)
        }}
        onFocus={(event) => {
          focused.current = true
          onFocus?.(event)
        }}
        onBlur={(event) => {
          focused.current = false
          setDraft(serializedValue)
          onBlur?.(event)
        }}
      />
    )
  },
)
