/** @jest-environment node */
import {
  invalidateDictionaryCache,
  registerAppDictionaryLoader,
} from '@open-mercato/shared/lib/i18n/server'
import {
  createActionLabelLocalizer,
  createActionLabelResolver,
  deriveCommandAuditKeys,
} from '../actionLabel'

const enDict: Record<string, string> = {
  'catalog.audit.products.update': 'Update product',
  'catalog.audit.products.delete': 'Delete product',
  'catalog.audit.categories.update': 'Update category',
  'catalog.audit.optionSchemas.create': 'Create option schema',
  'currencies.audit.create': 'Create currency',
  'currencies.rates.audit.create': 'Create exchange rate',
  'workflows.tasks.complete': 'Complete task',
  'audit_logs.actions.dataExport': 'Data export',
  'sales.audit.orders.export': 'Export order',
  'other.unrelated.export': 'Export order',
}

const plDict: Record<string, string> = {
  'catalog.audit.products.update': 'Zaktualizuj produkt',
  'catalog.audit.products.delete': 'Usuń produkt',
  'catalog.audit.categories.update': 'Zaktualizuj kategorię',
  'catalog.audit.optionSchemas.create': 'Utwórz schemat opcji',
  'currencies.audit.create': 'Utwórz walutę',
  'currencies.rates.audit.create': 'Utwórz kurs wymiany',
  'workflows.tasks.complete': 'Zakończ zadanie',
  'audit_logs.actions.dataExport': 'Eksport danych',
  'sales.audit.orders.export': 'Eksportuj zamówienie',
  'other.unrelated.export': 'Inny eksport',
}

describe('deriveCommandAuditKeys', () => {
  it('derives standard, camelCase, deduplicated-prefix, and raw commandId candidates', () => {
    expect(deriveCommandAuditKeys('catalog.products.update')).toEqual([
      'catalog.audit.products.update',
      'catalog.products.update',
    ])
    expect(deriveCommandAuditKeys('catalog.option-schemas.create')).toEqual([
      'catalog.audit.option-schemas.create',
      'catalog.audit.optionSchemas.create',
      'catalog.option-schemas.create',
    ])
    expect(deriveCommandAuditKeys('catalog.option_schemas.create')).toEqual([
      'catalog.audit.option_schemas.create',
      'catalog.audit.optionSchemas.create',
      'catalog.option_schemas.create',
    ])
    expect(deriveCommandAuditKeys('currencies.currencies.create')).toEqual([
      'currencies.audit.currencies.create',
      'currencies.audit.create',
      'currencies.currencies.create',
    ])
    expect(deriveCommandAuditKeys('catalog.option--__schemas.create')).toEqual([
      'catalog.audit.option--__schemas.create',
      'catalog.audit.optionSchemas.create',
      'catalog.option--__schemas.create',
    ])
    expect(deriveCommandAuditKeys('catalog.option-schemas---.create')).toEqual([
      'catalog.audit.option-schemas---.create',
      'catalog.audit.optionSchemas---.create',
      'catalog.option-schemas---.create',
    ])
    expect(deriveCommandAuditKeys('catalog.option--!schemas.create')).toEqual([
      'catalog.audit.option--!schemas.create',
      'catalog.option--!schemas.create',
    ])
    const longTrailing = `catalog.option-schemas${'-'.repeat(20_000)}.create`
    expect(deriveCommandAuditKeys(longTrailing)).toEqual([
      `catalog.audit.option-schemas${'-'.repeat(20_000)}.create`,
      `catalog.audit.optionSchemas${'-'.repeat(20_000)}.create`,
      longTrailing,
    ])
    expect(deriveCommandAuditKeys('cmd-1')).toEqual(['cmd-1'])
    expect(deriveCommandAuditKeys('   ')).toEqual([])
  })
})

describe('createActionLabelResolver', () => {
  it('translates key-valued actionLabel directly from viewerDict', () => {
    const resolvePl = createActionLabelResolver(plDict, [enDict])
    expect(resolvePl({ commandId: 'workflows.tasks.complete', actionLabel: 'workflows.tasks.complete' }))
      .toBe('Zakończ zadanie')
  })

  it('re-localizes Polish-stored labels into English and English-stored labels into Polish', () => {
    const resolveEn = createActionLabelResolver(enDict, [plDict])
    const resolvePl = createActionLabelResolver(plDict, [enDict])

    expect(resolveEn({ commandId: 'catalog.products.update', actionLabel: 'Zaktualizuj produkt' }))
      .toBe('Update product')
    expect(resolvePl({ commandId: 'catalog.products.update', actionLabel: 'Update product' }))
      .toBe('Zaktualizuj produkt')
    expect(resolvePl({ commandId: 'catalog.option-schemas.create', actionLabel: 'Create option schema' }))
      .toBe('Utwórz schemat opcji')
    expect(resolvePl({ commandId: 'currencies.currencies.create', actionLabel: 'Create currency' }))
      .toBe('Utwórz walutę')
  })

  it('resolves missing or commandId-identical actionLabel via commandId candidate keys', () => {
    const resolvePl = createActionLabelResolver(plDict, [enDict])

    expect(resolvePl({ commandId: 'catalog.products.update', actionLabel: null }))
      .toBe('Zaktualizuj produkt')
    expect(resolvePl({ commandId: 'catalog.products.update', actionLabel: 'catalog.products.update' }))
      .toBe('Zaktualizuj produkt')
  })

  it('reverse-looks up non-standard keys across supported locales preferring module and audit keys', () => {
    const resolvePl = createActionLabelResolver(plDict, [enDict])
    const resolveEn = createActionLabelResolver(enDict, [plDict])

    expect(resolvePl({ commandId: 'currencies.exchange-rates.create', actionLabel: 'Create exchange rate' }))
      .toBe('Utwórz kurs wymiany')
    expect(resolveEn({ commandId: 'data.export', actionLabel: 'Eksport danych' }))
      .toBe('Data export')
    expect(resolvePl({ commandId: 'data.export', actionLabel: 'Data export' }))
      .toBe('Eksport danych')
    // Both 'sales.audit.orders.export' and 'other.unrelated.export' have English value 'Export order'.
    // Same-module + .audit. key must win.
    expect(resolvePl({ commandId: 'sales.orders.export', actionLabel: 'Export order' }))
      .toBe('Eksportuj zamówienie')
    // Unrelated non-audit UI keys from another module must NOT hijack a custom actionLabel
    expect(resolvePl({ commandId: 'devices.sync.run', actionLabel: 'Export order' }))
      .toBe('Eksportuj zamówienie') // matched via cross-module .audit. key
    const scopedEn = { 'other.unrelated.badge': 'Active' }
    const scopedPl = { 'other.unrelated.badge': 'Aktywna' }
    const resolveScopedPl = createActionLabelResolver(scopedPl, [scopedEn])
    expect(resolveScopedPl({ commandId: 'devices.sync.run', actionLabel: 'Active' }))
      .toBe('Active')
  })

  it('falls back to commandId-derived candidate key when stored label is an untranslated fallback literal', () => {
    const resolvePl = createActionLabelResolver(plDict, [enDict])
    const resolveEn = createActionLabelResolver(enDict, [plDict])

    // Stored fallback 'Update catalog category' differs from en.json 'Update category'
    expect(resolvePl({ commandId: 'catalog.categories.update', actionLabel: 'Update catalog category' }))
      .toBe('Zaktualizuj kategorię')
    expect(resolveEn({ commandId: 'catalog.categories.update', actionLabel: 'Update catalog category' }))
      .toBe('Update category')
  })

  it('does not overwrite an interpolated actionLabel with an uninterpolated template placeholder', () => {
    const templateEn = { 'customer_groups.audit.credit.adjust': 'Reversal of adjustment {entryId}' }
    const templatePl = { 'customer_groups.audit.credit.adjust': 'Cofnięcie korekty {entryId}' }
    const resolveTemplatePl = createActionLabelResolver(templatePl, [templateEn])

    expect(
      resolveTemplatePl({
        commandId: 'customer_groups.credit.adjust',
        actionLabel: 'Reversal of adjustment 42',
      }),
    ).toBe('Reversal of adjustment 42')
  })

  it('preserves unknown labels, null without match, prototype keys, and empty viewerDict', () => {
    const resolvePl = createActionLabelResolver(plDict, [enDict])
    expect(resolvePl({ commandId: 'custom.unknown.action', actionLabel: 'Custom freeform label' }))
      .toBe('Custom freeform label')
    expect(resolvePl({ commandId: 'custom.unknown.action', actionLabel: null }))
      .toBeNull()
    expect(resolvePl({ commandId: 'toString', actionLabel: 'constructor' }))
      .toBe('constructor')

    const emptyResolver = createActionLabelResolver({}, [enDict, plDict])
    expect(emptyResolver({ commandId: 'catalog.products.update', actionLabel: 'Zaktualizuj produkt' }))
      .toBe('Zaktualizuj produkt')
  })
})

describe('createActionLabelLocalizer', () => {
  afterEach(() => {
    registerAppDictionaryLoader(async () => ({}))
    invalidateDictionaryCache()
  })

  it('loads cached dictionaries for other supported locales and localizes stored labels', async () => {
    registerAppDictionaryLoader(async (locale) => {
      if (locale === 'en') return enDict
      if (locale === 'pl') return plDict
      return {}
    })

    const localizeForEn = await createActionLabelLocalizer({ viewerLocale: 'en', viewerDict: enDict })
    expect(localizeForEn({ commandId: 'catalog.products.update', actionLabel: 'Zaktualizuj produkt' }))
      .toBe('Update product')
    expect(localizeForEn({ commandId: 'data.export', actionLabel: 'Eksport danych' }))
      .toBe('Data export')

    const localizeForPl = await createActionLabelLocalizer({ viewerLocale: 'pl', viewerDict: plDict })
    expect(localizeForPl({ commandId: 'catalog.products.update', actionLabel: 'Update product' }))
      .toBe('Zaktualizuj produkt')
  })
})
