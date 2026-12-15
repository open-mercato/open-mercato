'use client'

import * as React from 'react'
import type { CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import type { ContrastCheckEntry } from '../lib/palette'
import { BrandingColorFields } from './BrandingColorFields'
import { BrandingLogoFields, type LogoSlotState } from './BrandingLogoField'
import { BrandingSurfacesField } from './BrandingSurfacesField'
import { DraftObserver, type BrandingFormValues } from './brandingEditorTypes'

export type BrandingGroupsArgs = {
  t: (key: string, fallback?: string) => string
  canManage: boolean
  defaultProductName: string
  previewName: string
  lightLogo: LogoSlotState
  darkLogo: LogoSlotState
  contrast: ContrastCheckEntry[]
  serverErrors: Record<string, string>
  onSyncDraft: (next: BrandingFormValues) => void
  onChangeLight: (next: LogoSlotState) => void
  onChangeDark: (next: LogoSlotState) => void
}

export function buildBrandingFormGroups({
  t,
  canManage,
  defaultProductName,
  previewName,
  lightLogo,
  darkLogo,
  contrast,
  serverErrors,
  onSyncDraft,
  onChangeLight,
  onChangeDark,
}: BrandingGroupsArgs): CrudFormGroup[] {
  return [
    {
      id: 'identity',
      title: t('branding_profiles.sections.identity', 'Identity'),
      fields: [
        {
          id: 'productName',
          label: t('branding_profiles.fields.productName.label', 'Product name'),
          type: 'text',
          placeholder: defaultProductName,
          description: t(
            'branding_profiles.fields.productName.hint',
            'Up to 60 characters. Leave empty to use the platform name.',
          ),
        },
      ],
      component: ({ values }) => (
        <>
          <DraftObserver values={values} onSync={onSyncDraft} />
          {serverErrors.productName ? (
            <p role="alert" className="text-xs text-status-error-text">
              {serverErrors.productName}
            </p>
          ) : null}
        </>
      ),
    },
    {
      id: 'logos',
      title: t('branding_profiles.sections.logos', 'Logos'),
      component: () => (
        <BrandingLogoFields
          lightSlot={lightLogo}
          darkSlot={darkLogo}
          productName={previewName}
          readOnly={!canManage}
          lightError={serverErrors.logoLight}
          darkError={serverErrors.logoDark}
          onChangeLight={onChangeLight}
          onChangeDark={onChangeDark}
        />
      ),
    },
    {
      id: 'colors',
      title: t('branding_profiles.sections.colors', 'Colors & Contrast'),
      component: ({ values, setValue }) => (
        <BrandingColorFields
          primaryColor={typeof values.primaryColor === 'string' ? values.primaryColor : ''}
          accentColor={typeof values.accentColor === 'string' ? values.accentColor : ''}
          primaryForeground={typeof values.primaryForeground === 'string' ? values.primaryForeground : ''}
          accentForeground={typeof values.accentForeground === 'string' ? values.accentForeground : ''}
          contrast={contrast}
          readOnly={!canManage}
          primaryError={serverErrors.primaryColor}
          accentError={serverErrors.accentColor}
          onChangeField={(field, next) => setValue(field, next)}
        />
      ),
    },
    {
      id: 'surfaces',
      title: t('branding_profiles.sections.surfaces', 'Apply branding to'),
      component: ({ values, setValue }) => (
        <BrandingSurfacesField
          applyToLogin={Boolean(values.applyToLogin)}
          applyToPortal={Boolean(values.applyToPortal)}
          readOnly={!canManage}
          onChange={(field, checked) => setValue(field, checked)}
        />
      ),
    },
  ]
}
