'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'

type SecurityPasswordSectionProps = {
  onChangePassword: () => void
}

export default function SecurityPasswordSection({ onChangePassword }: SecurityPasswordSectionProps) {
  const t = useT()
  return (
    <Section
      title={t('security.profile.password.label', 'Password')}
      icon="key-round"
      headerTrailing={(
        <Button type="button" variant="outline" size="sm" className="font-normal" onClick={onChangePassword}>
          {t('security.profile.password.form.title', 'Change password')}
        </Button>
      )}
    />
  )
}
