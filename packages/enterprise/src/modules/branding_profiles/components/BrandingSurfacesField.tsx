'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Label } from '@open-mercato/ui/primitives/label'

export type BrandingSurfacesFieldProps = {
  applyToLogin: boolean
  applyToPortal: boolean
  readOnly: boolean
  onChange: (field: 'applyToLogin' | 'applyToPortal', checked: boolean) => void
}

export function BrandingSurfacesField({
  applyToLogin,
  applyToPortal,
  readOnly,
  onChange,
}: BrandingSurfacesFieldProps) {
  const t = useT()

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2">
        <Checkbox id="branding-apply-backend" checked disabled />
        <div className="space-y-0.5">
          <Label htmlFor="branding-apply-backend">
            {t('branding_profiles.fields.applyToBackend.label', 'Backend shell')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t(
              'branding_profiles.fields.applyToBackend.hint',
              'Always enabled when tenant branding is active.',
            )}
          </p>
        </div>
      </div>

      <div className="flex items-start gap-2">
        <Checkbox
          id="branding-apply-login"
          checked={applyToLogin}
          disabled={readOnly}
          onCheckedChange={(checked) => onChange('applyToLogin', checked === true)}
        />
        <div className="space-y-0.5">
          <Label htmlFor="branding-apply-login">
            {t('branding_profiles.fields.applyToLogin.label', 'Login page')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t(
              'branding_profiles.fields.applyToLogin.hint',
              'Apply branding to /login?tenant=<id> and returning visitors.',
            )}
          </p>
        </div>
      </div>

      <div className="flex items-start gap-2">
        <Checkbox
          id="branding-apply-portal"
          checked={applyToPortal}
          disabled={readOnly}
          onCheckedChange={(checked) => onChange('applyToPortal', checked === true)}
        />
        <div className="space-y-0.5">
          <Label htmlFor="branding-apply-portal">
            {t('branding_profiles.fields.applyToPortal.label', 'Customer portal')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t(
              'branding_profiles.fields.applyToPortal.hint',
              'Apply branding to customer portal pages for this tenant.',
            )}
          </p>
        </div>
      </div>
    </div>
  )
}
