/** @jest-environment jsdom */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { CrudCustomFieldRenderProps, CrudField, CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import enDict from '../../i18n/en.json'
import plDict from '../../i18n/pl.json'
import deDict from '../../i18n/de.json'
import esDict from '../../i18n/es.json'
import koDict from '../../i18n/ko.json'
import EnforcementPolicyForm, { type EnforcementPolicyFormValue } from '../EnforcementPolicyForm'
import SudoConfigCrudPage from '../SudoConfigCrudPage'
import { metadata as sudoCreateMeta } from '../../backend/security/sudo/create/page.meta'
import { metadata as sudoEditMeta } from '../../backend/security/sudo/[id]/edit/page.meta'
import { metadata as enforcementCreateMeta } from '../../backend/security/enforcement/create/page.meta'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/checkbox', () => ({
  Checkbox: ({ checked, onCheckedChange, disabled }: {
    checked: boolean
    onCheckedChange?: (checked: boolean) => void
    disabled?: boolean
  }) => (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../SudoProvider', () => ({
  SudoProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('../hooks/useSudoChallenge', () => ({
  useSudoChallenge: () => ({ requireSudo: jest.fn() }),
}))

jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({
  TenantSelect: ({
    id,
    emptyOptionLabel,
    includeEmptyOption,
  }: {
    id?: string
    emptyOptionLabel?: string
    includeEmptyOption?: boolean
  }) => (
    <select id={id} data-testid={id ?? 'tenant-select'}>
      {includeEmptyOption ? <option value="">{emptyOptionLabel}</option> : null}
    </select>
  ),
}))

jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({
  OrganizationSelect: ({
    id,
    emptyOptionLabel,
    includeEmptyOption,
  }: {
    id?: string
    emptyOptionLabel?: string
    includeEmptyOption?: boolean
  }) => (
    <select id={id} data-testid={id ?? 'organization-select'}>
      {includeEmptyOption ? <option value="">{emptyOptionLabel}</option> : null}
    </select>
  ),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    title,
    fields,
    groups,
    initialValues,
    submitLabel,
  }: {
    title?: string
    fields: Array<CrudField & { component?: React.ComponentType<Partial<CrudCustomFieldRenderProps>> }>
    groups?: CrudFormGroup[]
    initialValues: Record<string, unknown>
    submitLabel?: string
  }) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(initialValues)
    return (
      <form>
        {title ? <h1>{title}</h1> : null}
        {groups?.map((group) => (
          <section key={group.id}>
            {typeof group.title === 'string' ? <h2>{group.title}</h2> : null}
          </section>
        ))}
        {fields.map((field) => {
          const FieldComponent = 'component' in field ? field.component : undefined
          return (
            <div key={field.id} data-field-id={field.id}>
              <label htmlFor={field.id}>{field.label}</label>
              {FieldComponent ? (
                <FieldComponent
                  id={field.id}
                  value={values[field.id]}
                  values={values}
                  disabled={field.disabled}
                  setValue={(next: unknown) => setValues((current) => ({ ...current, [field.id]: next }))}
                />
              ) : null}
            </div>
          )
        })}
        {submitLabel ? <button type="submit">{submitLabel}</button> : null}
      </form>
    )
  },
}))

const ALL_LOCALE_DICTS = {
  en: enDict as Record<string, string>,
  pl: plDict as Record<string, string>,
  de: deDict as Record<string, string>,
  es: esDict as Record<string, string>,
  ko: koDict as Record<string, string>,
}

describe('Enterprise security create pages i18n', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('renders Polish labels on SudoConfigCrudPage create form without English fallbacks', () => {
    render(
      <I18nProvider locale="pl" dict={ALL_LOCALE_DICTS.pl}>
        <SudoConfigCrudPage mode="create" />
      </I18nProvider>,
    )

    expect(screen.getByRole('heading', { level: 1, name: 'Utwórz regułę sudo' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Cel' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Szczegóły' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Utwórz' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Dowolny tenant (cała platforma)' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Dowolna organizacja' })).toBeInTheDocument()

    expect(screen.queryByRole('heading', { name: 'Target' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Details' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument()
    expect(screen.queryByText('Any tenant (platform-wide)')).not.toBeInTheDocument()
    expect(screen.queryByText('Any organization')).not.toBeInTheDocument()
  })

  test('renders Polish labels on EnforcementPolicyForm create form including restricted method descriptions and organisation scope', async () => {
    jest.mocked(apiCall).mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        audience: 'backoffice',
        methods: [
          { type: 'totp', label: 'Authenticator app (TOTP)' },
          { type: 'passkey', label: 'Passkey' },
          { type: 'otp_email', label: 'Email OTP' },
        ],
      },
    } as Awaited<ReturnType<typeof apiCall>>)

    render(
      <I18nProvider locale="pl" dict={ALL_LOCALE_DICTS.pl}>
        <EnforcementPolicyForm
          backHref="/backend/security/enforcement"
          submitting={false}
          onSubmit={jest.fn()}
          onCancel={jest.fn()}
        />
      </I18nProvider>,
    )

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith('/api/security/enforcement/methods?audience=backoffice')
    })

    expect(screen.getByRole('heading', { level: 1, name: 'Utwórz politykę egzekwowania' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zezwól na wszystkie metody' })).toBeInTheDocument()
    const restrictButton = screen.getByRole('button', { name: 'Ogranicz do wybranych metod' })
    expect(restrictButton).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Allow all methods' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Restrict to selected methods' })).not.toBeInTheDocument()

    await waitFor(() => {
      expect(restrictButton).toBeEnabled()
    })
    fireEvent.click(restrictButton)
    expect(screen.getByText('Kod z aplikacji uwierzytelniającej (TOTP).')).toBeInTheDocument()
    expect(screen.getByText('Biometryczny klucz dostępu lub sprzętowy klucz bezpieczeństwa.')).toBeInTheDocument()
    expect(screen.getByText('Jednorazowy kod weryfikacyjny wysyłany e-mailem.')).toBeInTheDocument()
    expect(screen.queryByText('Authenticator app code (TOTP).')).not.toBeInTheDocument()
    expect(screen.queryByText('Biometric or security key passkey.')).not.toBeInTheDocument()
    expect(screen.queryByText('One-time verification code sent by email.')).not.toBeInTheDocument()

    const scopeContainer = screen.getByText('Zakres').parentElement
    const scopeSelect = scopeContainer?.querySelector('select')
    expect(scopeSelect).toBeTruthy()
    fireEvent.change(scopeSelect as HTMLSelectElement, { target: { value: 'organisation' } })

    expect(screen.getByText('Organizacja', { selector: 'label' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Wybierz tenant' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Wybierz organizację' })).toBeInTheDocument()
    expect(screen.queryByText('Select tenant')).not.toBeInTheDocument()
    expect(screen.queryByText('Select organization')).not.toBeInTheDocument()
  })

  test('resolves sudo and enforcement create/edit page metadata breadcrumbs cleanly in Polish and other locales', () => {
    const sudoCreateKeys = sudoCreateMeta.breadcrumb.map((item) => item.labelKey)
    const sudoEditKeys = sudoEditMeta.breadcrumb.map((item) => item.labelKey)
    const enforcementCreateKeys = enforcementCreateMeta.breadcrumb.map((item) => item.labelKey)

    expect(sudoCreateKeys).toEqual(['security.label', 'security.admin.sudo.title', 'ui.actions.create'])
    expect(sudoEditKeys).toEqual(['security.label', 'security.admin.sudo.title', 'ui.actions.edit'])
    expect(enforcementCreateKeys).toEqual(['security.label', 'security.admin.enforcement.title', 'ui.actions.create'])

    expect(ALL_LOCALE_DICTS.pl['security.label']).toBe('Bezpieczeństwo')
    expect(ALL_LOCALE_DICTS.pl['ui.actions.create']).toBe('Utwórz')
    expect(ALL_LOCALE_DICTS.de['ui.actions.create']).toBe('Erstellen')
    expect(ALL_LOCALE_DICTS.es['ui.actions.create']).toBe('Crear')
    expect(ALL_LOCALE_DICTS.ko['ui.actions.create']).toBe('생성')
  })

  test.each([
    ['pl', {
      create: 'Utwórz',
      target: 'Cel',
      details: 'Szczegóły',
      tenantPlaceholder: 'Dowolny tenant (cała platforma)',
      orgPlaceholder: 'Dowolna organizacja',
      allowAll: 'Zezwól na wszystkie metody',
      restrict: 'Ogranicz do wybranych metod',
    }],
    ['de', {
      create: 'Erstellen',
      target: 'Ziel',
      details: 'Details',
      tenantPlaceholder: 'Beliebiger Tenant (plattformweit)',
      orgPlaceholder: 'Beliebige Organisation',
      allowAll: 'Alle Methoden zulassen',
      restrict: 'Auf ausgewählte Methoden beschränken',
    }],
    ['es', {
      create: 'Crear',
      target: 'Objetivo',
      details: 'Detalles',
      tenantPlaceholder: 'Cualquier tenant (toda la plataforma)',
      orgPlaceholder: 'Cualquier organización',
      allowAll: 'Permitir todos los métodos',
      restrict: 'Restringir a los métodos seleccionados',
    }],
    ['ko', {
      create: '생성',
      target: '대상',
      details: '세부정보',
      tenantPlaceholder: '모든 테넌트(플랫폼 전체)',
      orgPlaceholder: '모든 조직',
      allowAll: '모든 방법 허용',
      restrict: '선택한 방법으로 제한',
    }],
  ] as const)('locale %s translates all security create-page keys', (locale, expected) => {
    const dict = ALL_LOCALE_DICTS[locale]
    expect(dict['ui.actions.create']).toBe(expected.create)
    expect(dict['security.admin.sudo.form.group.target']).toBe(expected.target)
    expect(dict['security.admin.sudo.form.group.details']).toBe(expected.details)
    expect(dict['security.admin.sudo.form.tenantPlaceholder']).toBe(expected.tenantPlaceholder)
    expect(dict['security.admin.sudo.form.organizationPlaceholder']).toBe(expected.orgPlaceholder)
    expect(dict['security.admin.enforcement.form.allowedMethodsAll']).toBe(expected.allowAll)
    expect(dict['security.admin.enforcement.form.allowedMethodsRestricted']).toBe(expected.restrict)
  })
})
