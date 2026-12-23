"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Input } from '@open-mercato/ui/primitives/input'
import { Switch } from '@open-mercato/ui/primitives/switch'
import {
  CompanySelectField,
  CountrySelectField,
  translateEudrCrudError,
  type CompanySnapshot,
} from './formConfig'
import {
  assertPointAreaWithinLimit,
  isPolygonGeometry,
  parsePlotAreaInput,
  parsePlotGeometryForSubmit,
} from './plotForm'
import { GeometryInput } from './GeometryInput'

type PlotFormValues = {
  supplierEntityId: string
  supplierSnapshot: CompanySnapshot | null
  name: string
  externalId: string
  description: string
  originCountry: string
  geometry: string
  areaHa: string
  producerName: string
  isActive: boolean
} & Record<string, unknown>

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

function isCompanySnapshot(value: unknown): value is CompanySnapshot {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type PlotCreateFormProps = {
  supplier?: { id: string; snapshot: CompanySnapshot | null }
  originCountry?: string
  onCancel?: () => void
  onCreated: (plotId: string, name: string) => void
}

export function PlotCreateForm({ supplier, originCountry, onCancel, onCreated }: PlotCreateFormProps) {
  const translate = useT()
  const [geometryDraft, setGeometryDraft] = React.useState('')
  const areaRequired = !isPolygonGeometry(geometryDraft)

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'supplierEntityId',
      layout: 'half',
      label: translate('eudr.plots.form.supplier'),
      type: 'custom',
      required: true,
      component: ({ id, value, setValue, setFormValue }) => (
        <CompanySelectField
          disabled={Boolean(supplier)}
          id={id}
          value={typeof value === 'string' ? value : null}
          onChange={(nextValue) => setValue(nextValue ?? '')}
          onSnapshot={(snapshot) => setFormValue?.('supplierSnapshot', snapshot)}
          placeholder={translate('eudr.evidenceSubmissions.form.supplierPlaceholder')}
          loadError={translate('eudr.evidenceSubmissions.form.supplierLoadError')}
        />
      ),
    },
    {
      id: 'name',
      layout: 'half',
      label: translate('eudr.plots.form.name'),
      type: 'text',
      required: true,
    },
    {
      id: 'externalId',
      layout: 'half',
      label: translate('eudr.plots.form.externalId'),
      type: 'text',
    },
    {
      id: 'description',
      label: translate('eudr.plots.form.description'),
      type: 'textarea',
      rows: 4,
    },
    {
      id: 'originCountry',
      layout: 'half',
      label: translate('eudr.plots.form.originCountry'),
      type: 'custom',
      required: true,
      component: ({ id, value, setValue, disabled }) => (
        <CountrySelectField
          id={id}
          value={typeof value === 'string' ? value : null}
          onChange={(nextValue) => setValue(nextValue ?? '')}
          disabled={disabled}
          placeholder={translate('eudr.plots.form.originCountryPlaceholder')}
        />
      ),
    },
    {
      id: 'geometry',
      label: translate('eudr.plots.form.geometry'),
      type: 'custom',
      required: true,
      component: ({ id, value, setValue, values, disabled }) => (
        <GeometryInput
          id={id}
          value={typeof value === 'string' ? value : ''}
          onChange={(nextValue) => {
            setValue(nextValue)
            setGeometryDraft(nextValue)
          }}
          disabled={disabled}
          areaHa={typeof values?.areaHa === 'string' || typeof values?.areaHa === 'number' ? String(values.areaHa) : ''}
        />
      ),
    },
    {
      id: 'areaHa',
      layout: 'half',
      label: translate('eudr.plots.form.areaHa'),
      type: 'custom',
      required: areaRequired,
      description: translate('eudr.plots.form.areaHaHelp'),
      component: ({ id, value, setValue, values, disabled }) => {
        const polygonGeometry = isPolygonGeometry(values?.geometry)
        return (
          <Input
            id={id}
            type="number"
            min="0"
            step="0.0001"
            value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
            disabled={disabled || polygonGeometry}
            onChange={(event) => setValue(event.target.value)}
          />
        )
      },
    },
    {
      id: 'producerName',
      label: translate('eudr.plots.form.producerName'),
      type: 'text',
    },
    {
      id: 'isActive',
      label: translate('eudr.plots.form.isActive'),
      type: 'custom',
      defaultValue: true,
      component: ({ value, setValue, disabled }) => (
        <Switch
          checked={value !== false}
          disabled={disabled}
          onCheckedChange={setValue}
        />
      ),
    },
  ], [translate, areaRequired, supplier])

  const groups = React.useMemo<CrudFormGroup[]>(() => [
    {
      id: 'details',
      title: translate('eudr.plots.form.details'),
      column: 1,
      fields: [
        'supplierEntityId',
        'name',
        'externalId',
        'originCountry',
      ],
    },
    {
      id: 'geometry',
      title: translate('eudr.plots.form.geometry'),
      column: 1,
      fields: [
        'geometry',
        'areaHa',
      ],
    },
    {
      id: 'attributes',
      title: translate('eudr.common.attributes'),
      column: 2,
      fields: [
        'producerName',
        ...(!supplier ? ['isActive'] : []),
      ],
    },
    {
      id: 'notes',
      title: translate('eudr.common.notes'),
      column: 2,
      fields: [
        'description',
      ],
    },
  ], [translate, supplier])

  return (
    <CrudForm<PlotFormValues>
      embedded={Boolean(onCancel)}
      title={onCancel ? undefined : translate('eudr.plots.create.title')}
      titleHeadingLevel={1}
      backHref={onCancel ? undefined : '/backend/eudr/plots'}
      cancelHref={onCancel ? undefined : '/backend/eudr/plots'}
      extraActions={onCancel ? (
        <Button type="button" variant="outline" onClick={onCancel}>{translate('common.cancel')}</Button>
      ) : undefined}
      submitLabel={translate('eudr.plots.form.submitCreate')}
      fields={fields}
      groups={groups}
      initialValues={{
        supplierEntityId: supplier?.id ?? '',
        supplierSnapshot: supplier?.snapshot ?? null,
        name: '',
        externalId: '',
        description: '',
        originCountry: originCountry ?? '',
        geometry: '',
        areaHa: '',
        producerName: '',
        isActive: true,
      }}
      onSubmit={async (values) => {
        const supplierEntityId = optionalText(values.supplierEntityId)
        if (!supplierEntityId) {
          const message = translate('eudr.plots.form.supplierRequired')
          throw createCrudFormError(message, { supplierEntityId: message })
        }
        const name = optionalText(values.name)
        if (!name) {
          const message = translate('eudr.plots.form.nameRequired')
          throw createCrudFormError(message, { name: message })
        }
        const originCountry = optionalText(values.originCountry)
        if (!originCountry) {
          const message = translate('eudr.plots.form.originCountryRequired')
          throw createCrudFormError(message, { originCountry: message })
        }
        const { geometry, plotType } = parsePlotGeometryForSubmit(values.geometry, translate)
        const areaHa = isPolygonGeometry(values.geometry) ? null : parsePlotAreaInput(values.areaHa, translate)
        assertPointAreaWithinLimit(plotType, areaHa, translate)
        const call = await createCrud<{ id?: string }>('eudr/plots', {
          supplierEntityId,
          supplierSnapshot: isCompanySnapshot(values.supplierSnapshot) ? values.supplierSnapshot : null,
          name,
          externalId: optionalText(values.externalId),
          description: optionalText(values.description),
          originCountry: originCountry.toUpperCase(),
          geometry,
          areaHa,
          producerName: optionalText(values.producerName),
          isActive: values.isActive !== false,
        }, {
          errorMessage: translate('eudr.plots.form.createError'),
        }).catch((err) => {
          throw translateEudrCrudError(err, translate)
        })
        const plotId = optionalText(call.result?.id)
        if (!plotId) throw createCrudFormError(translate('eudr.plots.form.createError'))
        flash(translate('eudr.plots.form.createSuccess'), 'success')
        onCreated(plotId, name)
      }}
    />
  )
}
