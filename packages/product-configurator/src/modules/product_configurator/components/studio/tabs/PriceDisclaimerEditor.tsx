"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Textarea } from '@open-mercato/ui/primitives/textarea'

type PriceDisclaimerEditorProps = {
  value: string | undefined
  disabled: boolean
  /** `undefined` removes the disclaimer from the draft. */
  onSave: (value: string | undefined) => void
  onDirtyChange: (dirty: boolean) => void
}

/** `commercial.priceDisclaimer`, edited locally and written to the draft on Save. */
export function PriceDisclaimerEditor({ value, disabled, onSave, onDirtyChange }: PriceDisclaimerEditorProps) {
  const t = useT()
  const saved = (value ?? '').trim()
  const [text, setText] = React.useState(saved)
  const dirty = text.trim() !== saved
  const fieldId = React.useId()

  React.useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  const save = () => {
    const trimmed = text.trim()
    setText(trimmed)
    onSave(trimmed ? trimmed : undefined)
  }

  return (
    <section className="space-y-3" data-testid="price-disclaimer-editor">
      <FormField
        id={fieldId}
        label={t('product_configurator.studio.overview.disclaimer.label', 'Price disclaimer')}
        description={t('product_configurator.studio.overview.disclaimer.hint', 'A note on the price, for example what the net price does not include.')}
      >
        <Textarea id={fieldId} value={text} rows={2} disabled={disabled} onChange={(event) => setText(event.target.value)} />
      </FormField>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={disabled || !dirty} onClick={save}>
          {t('product_configurator.studio.overview.disclaimer.save', 'Save disclaimer')}
        </Button>
        {dirty ? (
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => setText(saved)}>
            {t('product_configurator.studio.overview.specification.reset', 'Reset')}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
