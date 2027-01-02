import type { AwilixContainer } from 'awilix'
import { applyLocalizedContent } from '@open-mercato/shared/lib/localization/resolver'
import { registerTranslatableFields } from '@open-mercato/shared/lib/localization/translatable-fields'
import type { TranslationOverlayFn } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { translatableFields } from '../../translations'
import { localizeFieldDefinitions } from '../localize-definitions'

registerTranslatableFields(translatableFields)

const container = {} as AwilixContainer
const entityId = 'customers:customer_person_profile'
const recordId = `${entityId}:tax_regime`
const definition = {
  entityId,
  key: 'tax_regime',
  kind: 'select',
  label: 'Tax regime',
  description: 'How the contact is taxed',
  options: [{ value: '48', label: 'VAT registered' }, { value: '49', label: 'Not registered' }],
}

type StoredTranslations = Record<string, Record<string, Record<string, Record<string, string>>>>

function createOverlay(stored: StoredTranslations) {
  return jest.fn<ReturnType<TranslationOverlayFn>, Parameters<TranslationOverlayFn>>(async (items, options) =>
    items.map((item) => applyLocalizedContent(
      item, stored[options.organizationId ?? 'tenant']?.[String(item.id)], options.locale, options.entityType,
    )))
}

describe('localizeFieldDefinitions', () => {
  it('applies saved label, description and option translations and leaves the rest untouched', async () => {
    const overlay = createOverlay({ 'org-1': { [recordId]: { pl: {
      label: 'Forma opodatkowania', description: 'Sposób opodatkowania', 'options.48.label': 'Podatnik VAT',
    } } } })

    const [localized] = await localizeFieldDefinitions([definition], {
      overlay, locale: 'pl', tenantId: 'tenant-1', organizationId: 'org-1', container,
    })

    expect(localized).toEqual({
      ...definition,
      label: 'Forma opodatkowania',
      description: 'Sposób opodatkowania',
      options: [{ value: '48', label: 'Podatnik VAT' }, { value: '49', label: 'Not registered' }],
    })
  })

  it('falls back to the tenant-wide translation per text and prefers the organization one', async () => {
    const overlay = createOverlay({
      tenant: { [recordId]: { pl: { label: 'Tenant', description: 'Opis wspólny' } } },
      'org-1': { [recordId]: { pl: { label: 'Organizacja' } } },
    })

    const [localized] = await localizeFieldDefinitions([definition], {
      overlay, locale: 'pl', tenantId: 'tenant-1', organizationId: 'org-1', container,
    })

    expect(localized).toMatchObject({ label: 'Organizacja', description: 'Opis wspólny' })
    expect(overlay.mock.calls.map(([, options]) => options.organizationId)).toEqual([null, 'org-1'])
  })

  it('keeps the stored text for blank translations and other languages', async () => {
    const overlay = createOverlay({ tenant: { [recordId]: { pl: { label: '  ' }, de: { label: 'Steuerart' } } } })
    const options = { overlay, tenantId: 'tenant-1', organizationId: null, container }

    expect((await localizeFieldDefinitions([definition], { ...options, locale: 'pl' }))[0].label).toBe('Tax regime')
    expect((await localizeFieldDefinitions([definition], { ...options, locale: 'en' }))[0].label).toBe('Tax regime')
    expect((await localizeFieldDefinitions([definition], { ...options, locale: 'de' }))[0].label).toBe('Steuerart')
  })
})
