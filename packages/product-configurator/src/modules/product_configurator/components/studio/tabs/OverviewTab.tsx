"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudCustomFieldRenderProps, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Input } from '@open-mercato/ui/primitives/input'
import { MODELS_API, parseSaveResponse } from '../studioApi'
import { useCatalogLabels } from '../useCatalogLabels'
import { FixedSpecificationEditor } from './FixedSpecificationEditor'
import { PriceDisclaimerEditor } from './PriceDisclaimerEditor'
import type { StudioTabProps } from './types'

type OverviewValues = {
  id: string
  title: string
  modelKey: string
  currencyCode: string
  product: string
  priceKind: string
}

type TitleInputProps = CrudCustomFieldRenderProps & {
  savedTitle: string
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * Reports its own dirtiness to the studio guard. CrudForm's `trackDirtyWhenEmbedded` would install a second
 * navigation guard next to the studio one, and both would answer browser Back.
 */
function TitleInput({ id, value, error, disabled, setValue, savedTitle, onDirtyChange }: TitleInputProps) {
  const text = typeof value === 'string' ? value : ''
  const dirty = text !== savedTitle
  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  return (
    <Input
      id={id}
      value={text}
      maxLength={200}
      disabled={disabled}
      aria-invalid={error ? true : undefined}
      onChange={(event) => setValue(event.target.value)}
    />
  )
}

/**
 * The title is saved on its own; the fixed specification goes to the draft. Key, currency, product and price kind
 * are fixed when the model is created.
 */
export function OverviewTab({ model, definition, readOnly, lockToken, onChange, onModelSaved, onConflict, onDirtyChange }: StudioTabProps) {
  const t = useT()
  const priceKindId = definition.commercial.priceKindId
  const labels = useCatalogLabels(model.productId, priceKindId)
  const unknown = t('product_configurator.studio.header.unknown', 'Unknown')

  const [titleDirty, setTitleDirty] = React.useState(false)
  const [specificationDirty, setSpecificationDirty] = React.useState(false)
  const [disclaimerDirty, setDisclaimerDirty] = React.useState(false)
  React.useEffect(() => {
    onDirtyChange?.(titleDirty || specificationDirty || disclaimerDirty)
  }, [disclaimerDirty, onDirtyChange, specificationDirty, titleDirty])
  React.useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const fields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'title',
        type: 'custom',
        label: t('product_configurator.studio.overview.title', 'Title'),
        required: true,
        component: (props) => <TitleInput {...props} savedTitle={model.title} onDirtyChange={setTitleDirty} />,
      },
      { id: 'modelKey', type: 'text', label: t('product_configurator.studio.overview.modelKey', 'Key'), disabled: true, layout: 'half' },
      { id: 'currencyCode', type: 'text', label: t('product_configurator.studio.overview.currency', 'Currency'), disabled: true, layout: 'half' },
      { id: 'product', type: 'text', label: t('product_configurator.studio.overview.product', 'Catalog product'), disabled: true, layout: 'half' },
      { id: 'priceKind', type: 'text', label: t('product_configurator.studio.overview.priceKind', 'Price kind'), disabled: true, layout: 'half' },
    ],
    [model.title, t],
  )

  const initialValues = React.useMemo<OverviewValues>(
    () => ({
      id: model.id,
      title: model.title,
      modelKey: model.modelKey,
      currencyCode: model.currencyCode,
      product: labels.product ?? unknown,
      priceKind: labels.priceKind ?? unknown,
    }),
    [labels.priceKind, labels.product, model.currencyCode, model.id, model.modelKey, model.title, unknown],
  )

  const handleSubmit = async (values: OverviewValues) => {
    const title = values.title.trim()
    if (!title) {
      const message = t('product_configurator.studio.overview.titleRequired', 'Enter a title.')
      throw createCrudFormError(message, { title: message })
    }
    try {
      // eslint-disable-next-line om-ds/require-loading-state -- a write inside CrudForm onSubmit; CrudForm owns the pending state.
      const call = await apiCallOrThrow(MODELS_API, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: model.id, title }),
      })
      const saved = parseSaveResponse(call.result)
      if (!saved) throw createCrudFormError(t('product_configurator.studio.overview.saveFailed', 'Could not save the title.'))
      onModelSaved({ title, updatedAt: saved.updatedAt })
      flash(t('product_configurator.studio.overview.saved', 'Title saved.'), 'success')
    } catch (error) {
      if (!extractOptimisticLockConflict(error)) throw error
      // Rethrowing the 409 would let CrudForm replace the studio's conflict bar with one that reloads the page and drops the draft.
      onConflict(error)
      const message = t('product_configurator.studio.overview.conflict', 'Someone else saved this model. Refresh to load their version.')
      throw createCrudFormError(message, { title: message })
    }
  }

  return (
    <div className="space-y-6">
      <CrudForm<OverviewValues>
        embedded
        formId={`product_configurator-model-overview-${model.id}`}
        fields={fields}
        initialValues={initialValues}
        optimisticLockUpdatedAt={lockToken}
        readOnly={readOnly || labels.organizationRequired}
        submitLabel={t('product_configurator.studio.overview.submit', 'Save title')}
        onSubmit={handleSubmit}
      />
      <PriceDisclaimerEditor
        value={definition.commercial.priceDisclaimer}
        disabled={readOnly}
        onSave={(priceDisclaimer) =>
          onChange((current) => {
            const commercial = { ...current.commercial, priceDisclaimer }
            if (priceDisclaimer === undefined) delete commercial.priceDisclaimer
            return { ...current, commercial }
          })
        }
        onDirtyChange={setDisclaimerDirty}
      />
      <FixedSpecificationEditor
        rows={definition.fixedSpecification}
        disabled={readOnly}
        onSave={(fixedSpecification) => onChange((current) => ({ ...current, fixedSpecification }))}
        onDirtyChange={setSpecificationDirty}
      />
    </div>
  )
}
