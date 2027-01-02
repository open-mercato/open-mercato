import { expect, test, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  VERSIONS_PATH,
  createPriceKindFixture,
  createUnitProductFixture,
  deleteModelIfExists,
  deletePriceKindIfExists,
  readModel,
  uniqueSuffix,
} from './helpers/fixtures'
import { buildStudioReferenceDefinition, canonicalize, studioReferenceParts, type StudioReferencePart } from './helpers/studioReference'
import {
  MODELS_LIST_URL,
  addCalculatedCondition,
  addFeature,
  openTab,
  pickOption,
  publish,
  saveDraft,
} from './helpers/studioUi'

const CURRENCY = 'EUR'

async function pickFromCombobox(page: Page, fieldId: string, search: string, option: string): Promise<void> {
  await page.getByRole('dialog').locator(`[data-crud-field-id="${fieldId}"]`).getByRole('combobox').fill(search)
  await page.getByRole('option', { name: new RegExp(`^${option}`) }).first().click()
}

async function createModelThroughDialog(page: Page, input: { title: string; modelKey: string; productTitle: string; priceKindTitle: string }) {
  await page.goto(MODELS_LIST_URL, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Create model' }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('Create configuration model')).toBeVisible()
  await dialog.locator('[data-crud-field-id="title"] input').fill(input.title)
  await dialog.locator('[data-crud-field-id="modelKey"] input').fill(input.modelKey)
  await pickFromCombobox(page, 'productId', input.productTitle, input.productTitle)
  const currency = dialog.locator('[data-crud-field-id="currencyCode"]').getByRole('combobox')
  await currency.fill(CURRENCY)
  await currency.press('Enter')
  // The price-kind search matches only a leading word of the title (pre-existing catalog behaviour, see TC-CAT-PRICES-001).
  await pickFromCombobox(page, 'priceKindId', 'QA', input.priceKindTitle)
  await dialog.getByRole('button', { name: 'Create model' }).click()
  await expect(page.getByTestId('model-studio')).toBeVisible({ timeout: 30_000 })
  const match = new URL(page.url()).pathname.match(/models\/([0-9a-f-]{36})$/)
  expect(match, 'the create dialog opens the studio of the new model').toBeTruthy()
  return match?.[1] ?? ''
}

async function addFormula(page: Page, formula: { label: string; key: string; expression: string; unit?: string; decimals: string }) {
  await page.getByRole('button', { name: 'Add formula', exact: true }).click()
  const editor = page.getByTestId('formula-editor')
  await editor.getByLabel('Name', { exact: true }).fill(formula.label)
  await editor.getByLabel('Key', { exact: true }).fill(formula.key)
  const expression = editor.getByRole('combobox', { name: 'Expression' })
  await expression.fill(formula.expression)
  await expression.press('Tab')
  if (formula.unit) await editor.getByLabel('Unit', { exact: true }).fill(formula.unit)
  await pickOption(page, editor.getByLabel('Decimals', { exact: true }), formula.decimals)
  await editor.getByRole('button', { name: 'Save formula', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

async function startLookup(page: Page, lookup: { label: string; key: string; kind: 'Value' | 'Permitted options'; keyedBy: string }) {
  await page.getByRole('button', { name: 'Add lookup', exact: true }).click()
  const editor = page.getByTestId('lookup-editor')
  await editor.getByLabel('Name', { exact: true }).fill(lookup.label)
  await editor.getByLabel('Key', { exact: true }).fill(lookup.key)
  await editor.getByRole('radio', { name: lookup.kind, exact: true }).click()
  await pickOption(page, editor.getByLabel('Keyed by', { exact: true }), lookup.keyedBy)
  return editor
}

async function addValueLookup(page: Page, lookup: { label: string; key: string; keyedBy: string; rows: Array<[string, string]> }) {
  const editor = await startLookup(page, { ...lookup, kind: 'Value' })
  for (const [option, value] of lookup.rows) await editor.getByLabel(`Value for ${option}`, { exact: true }).fill(value)
  await expect(editor.getByTestId('lookup-coverage')).toContainText('has a row')
  await editor.getByRole('button', { name: 'Save lookup', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

async function addPermittedLookup(
  page: Page,
  lookup: { label: string; key: string; keyedBy: string; values: string[]; rows: Array<[string, string[]]> },
) {
  const editor = await startLookup(page, { ...lookup, kind: 'Permitted options' })
  const newValue = editor.getByRole('textbox', { name: 'New allowed value', exact: true })
  for (const value of lookup.values) {
    await newValue.fill(value)
    await newValue.press('Enter')
  }
  for (const [option, values] of lookup.rows) {
    const group = editor.getByRole('group', { name: `Allowed values for ${option}`, exact: true })
    for (const value of values) await group.getByRole('button', { name: value, exact: true }).click()
  }
  await expect(editor.getByTestId('lookup-coverage')).toContainText('has a row')
  await editor.getByRole('button', { name: 'Save lookup', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

type ConditionInput =
  | { feature: string; op?: string; option?: string; number?: string }
  | { formula: string; operator: string; value: string }
  | { textFeature: string; op?: 'contains' | 'does not contain'; text: string }
  | { lookupFeature: string; lookup: string }

/** Adds one condition row of any kind to the condition editor inside `scope`. */
async function addCondition(page: Page, scope: Locator, condition: ConditionInput): Promise<void> {
  if ('formula' in condition) {
    await addCalculatedCondition(page, scope, condition.formula, condition.operator, condition.value)
    return
  }
  const rows = scope.getByTestId('condition-row')
  const index = await rows.count()
  if ('textFeature' in condition) {
    await scope.getByRole('button', { name: 'Text contains', exact: true }).click()
    const row = rows.nth(index)
    await pickOption(page, row.getByRole('combobox', { name: 'Feature', exact: true }), condition.textFeature)
    if (condition.op === 'does not contain') await pickOption(page, row.getByRole('combobox', { name: 'Operator', exact: true }), condition.op)
    const text = row.getByRole('textbox', { name: 'Text', exact: true })
    await text.fill(condition.text)
    await text.press('Tab')
    return
  }
  if ('lookupFeature' in condition) {
    await scope.getByRole('button', { name: 'Not in lookup', exact: true }).click()
    const row = rows.nth(index)
    await pickOption(page, row.getByRole('combobox', { name: 'Feature', exact: true }), condition.lookupFeature)
    await pickOption(page, row.getByRole('combobox', { name: 'Lookup', exact: true }), condition.lookup)
    return
  }
  await scope.getByRole('button', { name: 'Feature value', exact: true }).click()
  const row = rows.nth(index)
  await pickOption(page, row.getByRole('combobox', { name: 'Feature', exact: true }), condition.feature)
  if (condition.op) await pickOption(page, row.getByRole('combobox', { name: 'Operator', exact: true }), condition.op)
  if (condition.option !== undefined) await pickOption(page, row.getByRole('combobox', { name: 'Value', exact: true }), condition.option)
  if (condition.number !== undefined) {
    const value = row.getByRole('textbox', { name: 'Value', exact: true })
    await value.fill(condition.number)
    await value.press('Tab')
  }
}

type RuleInput = {
  label: string
  id: string
  order: string
  effect: 'Blocks' | 'Warns' | 'Sets a value' | 'Surcharge'
  conditions: ConditionInput[]
  message: string
  /** Fields highlighted for the rep, added to or removed from the ones the conditions prefill. */
  addFeatureKeys?: string[]
  removeFeatureKeys?: string[]
  action?:
    | { kind: 'Set a value'; field: string; value: string }
    | { kind: 'Map values'; field: string; from: string; to: string }
    | { kind: 'Default from a permitted lookup'; field: string; lookup: string }
}

async function addRule(page: Page, rule: RuleInput) {
  await page.getByRole('button', { name: 'Add rule', exact: true }).click()
  const editor = page.getByTestId('rule-editor')
  await editor.getByLabel('Name', { exact: true }).fill(rule.label)
  await editor.getByLabel('Id', { exact: true }).fill(rule.id)
  await editor.getByLabel('Order', { exact: true }).fill(rule.order)
  await editor.getByRole('radio', { name: rule.effect, exact: true }).click()
  for (const condition of rule.conditions) await addCondition(page, editor, condition)
  if (rule.action) {
    const action = editor.getByTestId('rule-action-editor')
    await action.getByRole('radio', { name: rule.action.kind, exact: true }).click()
    await pickOption(page, action.getByRole('combobox', { name: 'Field to change' }), rule.action.field)
    if (rule.action.kind === 'Set a value') {
      await pickOption(page, action.getByRole('combobox', { name: 'Value', exact: true }), rule.action.value)
    } else if (rule.action.kind === 'Map values') {
      await action.getByRole('button', { name: 'Add row', exact: true }).click()
      const row = action.getByTestId('rule-map-row').first()
      await pickOption(page, row.getByRole('combobox', { name: 'Current value', exact: true }), rule.action.from)
      await pickOption(page, row.getByRole('combobox', { name: 'New value', exact: true }), rule.action.to)
    } else {
      await pickOption(page, action.getByRole('combobox', { name: 'Lookup' }), rule.action.lookup)
    }
  }
  await editor.getByLabel('Message', { exact: true }).fill(rule.message)
  const featureKeys = editor.getByTestId('rule-feature-keys')
  for (const name of rule.removeFeatureKeys ?? []) {
    await featureKeys.getByRole('button', { name: new RegExp(`^Remove ${name}`) }).click()
  }
  for (const key of rule.addFeatureKeys ?? []) {
    const tags = featureKeys.getByRole('textbox')
    await tags.fill(key)
    await tags.press('Enter')
  }
  await editor.getByRole('button', { name: 'Save rule', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

type BomInput = {
  id: string
  order: string
  part: { sku: string; title: string } | { lookup: string }
  unit: 'pc' | 'm'
  quantity: { number: string } | { formula: string }
  when?: ConditionInput
  rule?: string
}

async function addBomLine(page: Page, line: BomInput) {
  await page.getByRole('button', { name: 'Add line', exact: true }).click()
  const editor = page.getByTestId('bom-line-editor')
  if ('sku' in line.part) {
    await editor.getByRole('radio', { name: 'Fixed SKU', exact: true }).click()
    await editor.getByLabel('SKU', { exact: true }).fill(line.part.sku)
    await expect(editor.getByTestId('bom-sku-title')).toHaveText(line.part.title, { timeout: 15_000 })
  } else {
    await editor.getByRole('radio', { name: 'SKU from lookup', exact: true }).click()
    await pickOption(page, editor.getByLabel('Value lookup with SKUs', { exact: true }), line.part.lookup)
  }
  if ('number' in line.quantity) {
    await editor.getByRole('radio', { name: 'Number', exact: true }).click()
    await editor.getByLabel('Quantity per configured product', { exact: true }).fill(line.quantity.number)
  } else {
    await editor.getByRole('radio', { name: 'Formula', exact: true }).click()
    await pickOption(page, editor.getByRole('combobox', { name: 'Formula', exact: true }), line.quantity.formula)
  }
  await expect(editor.getByTestId('bom-unit')).toContainText(line.unit, { timeout: 15_000 })
  if (line.when) await addCondition(page, editor, line.when)
  if (line.rule) await pickOption(page, editor.getByLabel('Surcharge rule', { exact: true }), line.rule)
  await editor.getByLabel('Line id', { exact: true }).fill(line.id)
  await editor.getByLabel('Order', { exact: true }).fill(line.order)
  await editor.getByRole('button', { name: 'Save line', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

async function fillOverview(page: Page, input: { disclaimer: string; specification: Array<{ label: string; value: string }> }) {
  await openTab(page, 'Overview')
  const disclaimer = page.getByTestId('price-disclaimer-editor')
  await disclaimer.getByLabel('Price disclaimer', { exact: true }).fill(input.disclaimer)
  await disclaimer.getByRole('button', { name: 'Save disclaimer', exact: true }).click()
  const specification = page.getByTestId('fixed-specification-editor')
  for (const [index, line] of input.specification.entries()) {
    await specification.getByRole('button', { name: 'Add line', exact: true }).click()
    const row = specification.getByRole('group', { name: `Line ${index + 1}`, exact: true })
    await row.getByLabel('Label', { exact: true }).fill(line.label)
    await row.getByLabel('Value', { exact: true }).fill(line.value)
  }
  await specification.getByRole('button', { name: 'Save specification', exact: true }).click()
  await expect(specification.getByRole('button', { name: 'Save specification', exact: true })).toBeDisabled()
}

const YES = 'Yes'
const BOOM = 'Boom length (boom)'
const ATTACHMENT = 'Attachment (attachment)'
const CAB = 'Cab (cab)'
const TYRES = 'Tyres (tyres)'
const BALLAST = 'Rear ballast (ballast_kg)'
const LIGHTS = 'Work lights (lights)'
const WINTER = 'Winter package (winter_pack)'
const AUX = 'Auxiliary hydraulics (aux_hydraulics)'

test.describe('TC-PCFG-010: build the reference model in the studio', () => {
  test.use({ actionTimeout: 15_000 })

  test('creates a blank model in the dialog, builds the whole reference model through the forms, publishes and matches it', async ({ page, request }) => {
    test.setTimeout(1_200_000)
    const token = await getAuthToken(request, 'admin')
    const suffix = uniqueSuffix()
    const parts = studioReferenceParts(suffix)
    const part = (sku: string): StudioReferencePart => {
      const found = parts.find((entry) => entry.sku === sku)
      if (!found) throw new Error(`[internal] no reference part ${sku}`)
      return found
    }
    const fixed = (sku: string) => ({ sku: part(sku).fixtureSku, title: part(sku).fixtureTitle })
    const productTitle = `QA PCFG 010 telehandler ${suffix}`
    const priceKindTitle = `QA PCFG 010 ${suffix}`
    const productIds: string[] = []
    let priceKindId: string | null = null
    let modelId: string | null = null

    try {
      productIds.push(await createUnitProductFixture(request, token, { title: productTitle, sku: `QA-PCFG-010-${suffix}` }))
      for (const entry of parts) {
        productIds.push(await createUnitProductFixture(request, token, { title: entry.fixtureTitle, sku: entry.fixtureSku, unit: entry.unit }))
      }
      priceKindId = await createPriceKindFixture(request, token, CURRENCY, priceKindTitle)

      await login(page, 'admin')
      modelId = await createModelThroughDialog(page, {
        title: `QA PCFG 010 ${suffix}`,
        modelKey: `qa-pcfg-010-${suffix}`,
        productTitle,
        priceKindTitle,
      })

      await fillOverview(page, {
        disclaimer: 'Net prices ex works, without delivery and commissioning.',
        specification: [
          { label: 'Engine', value: '75 kW diesel' },
          { label: 'Drive', value: '4x4, four-wheel steering' },
        ],
      })

      await openTab(page, 'Features')
      await addFeature(page, {
        label: 'Paint',
        key: 'paint',
        type: 'Color',
        options: [
          { label: 'Signal yellow', value: 'yellow', swatch: '#F2B705' },
          { label: 'Farm green', value: 'green', swatch: '#2E6B30' },
        ],
        defaultValue: 'Signal yellow',
        inSummary: false,
        group: 'Finish',
        order: '6',
      })
      await addFeature(page, {
        label: 'Boom length',
        key: 'boom',
        type: 'Choice',
        options: [{ label: '10', value: '10' }, { label: '14', value: '14' }],
        unit: 'm',
        defaultValue: '10',
        group: 'Machine',
        order: '1',
      })
      await addFeature(page, {
        label: 'Attachment',
        key: 'attachment',
        type: 'Choice',
        options: [{ label: 'Pallet forks', value: 'forks' }, { label: 'General-purpose bucket', value: 'bucket' }],
        defaultValue: 'Pallet forks',
        group: 'Machine',
        order: '2',
      })
      await addFeature(page, { label: 'Auxiliary hydraulics', key: 'aux_hydraulics', type: 'Yes/no', defaultValue: 'No', group: 'Machine', order: '5' })
      await addFeature(page, {
        label: 'Cab',
        key: 'cab',
        type: 'Choice',
        options: [{ label: 'Open ROPS canopy', value: 'open' }, { label: 'Enclosed cab', value: 'enclosed' }],
        defaultValue: 'Open ROPS canopy',
        group: 'Cab',
        order: '3',
      })
      await addFeature(page, {
        label: 'Cab heater',
        key: 'heater',
        type: 'Yes/no',
        defaultValue: 'No',
        visibleWhen: { feature: CAB, value: 'Enclosed cab' },
        group: 'Cab',
        order: '4',
      })

      await openTab(page, 'Lookups')
      await addValueLookup(page, {
        label: 'Boom parts',
        key: 'boom_skus',
        keyedBy: BOOM,
        rows: [['10', part('TH-BOOM-10').fixtureSku], ['14', part('TH-BOOM-14').fixtureSku]],
      })
      await addValueLookup(page, {
        label: 'Attachment parts',
        key: 'attachment_skus',
        keyedBy: ATTACHMENT,
        rows: [['Pallet forks', part('TH-ATT-FORKS').fixtureSku], ['General-purpose bucket', part('TH-ATT-BUCKET').fixtureSku]],
      })
      await addValueLookup(page, { label: 'Rated load by boom', key: 'rated_load', keyedBy: BOOM, rows: [['10', '3500'], ['14', '3000']] })
      await addValueLookup(page, {
        label: 'Attachment weight',
        key: 'attachment_weight',
        keyedBy: ATTACHMENT,
        rows: [['Pallet forks', '190'], ['General-purpose bucket', '430']],
      })
      await addPermittedLookup(page, {
        label: 'Tyres approved for each boom',
        key: 'tyres_by_boom',
        keyedBy: BOOM,
        values: ['standard', 'agri', 'heavy'],
        rows: [['10', ['standard', 'agri', 'heavy']], ['14', ['standard', 'heavy']]],
      })

      await openTab(page, 'Features')
      await addFeature(page, {
        label: 'Tyres',
        key: 'tyres',
        type: 'Choice',
        options: [
          { label: 'Standard tread', value: 'standard' },
          { label: 'Farm tread', value: 'agri' },
          { label: 'Heavy-duty', value: 'heavy' },
        ],
        optionsFromLookup: 'Tyres approved for each boom (tyres_by_boom)',
        defaultValue: 'Standard tread',
        group: 'Machine',
        order: '7',
      })
      await addFeature(page, {
        label: 'Rear ballast',
        key: 'ballast_kg',
        type: 'Number',
        number: { min: '0', max: '600', step: '100', unit: 'kg' },
        defaultValue: '0',
        group: 'Machine',
        order: '8',
      })
      await addFeature(page, {
        label: 'Work lights',
        key: 'lights',
        type: 'Choice',
        options: [
          { label: 'None', value: 'none' },
          { label: 'Front', value: 'front' },
          { label: 'Front and rear', value: 'front rear' },
        ],
        defaultValue: 'None',
        group: 'Cab',
        order: '9',
      })
      await addFeature(page, { label: 'Winter package', key: 'winter_pack', type: 'Yes/no', defaultValue: 'No', group: 'Cab', order: '10' })

      await openTab(page, 'Formulas')
      await addFormula(page, { label: 'Hydraulic hose length', key: 'hose_m', expression: 'feature.boom * 2 + 0.5', unit: 'm', decimals: '1' })
      await addFormula(page, { label: 'Rated load', key: 'rated_load_kg', expression: 'lookup.rated_load', unit: 'kg', decimals: '0' })
      await addFormula(page, {
        label: 'Rated load without the attachment',
        key: 'net_load_kg',
        expression: 'formula.rated_load_kg - lookup.attachment_weight',
        unit: 'kg',
        decimals: '0',
      })
      await addFormula(page, { label: 'Ballast slabs', key: 'ballast_slabs', expression: 'feature.ballast_kg / 100', decimals: '0' })

      await openTab(page, 'Rules')
      await addRule(page, {
        label: 'Long hose runs need auxiliary hydraulics',
        id: 'F-LONG-BOOM-HYDRAULICS',
        order: '1',
        effect: 'Sets a value',
        conditions: [{ formula: 'Hydraulic hose length (hose_m)', operator: '>', value: '25' }],
        action: { kind: 'Set a value', field: AUX, value: YES },
        message: 'A boom with {formula.hose_m} m of hose comes with auxiliary hydraulics.',
        addFeatureKeys: ['aux_hydraulics'],
      })
      await addRule(page, {
        label: 'Reduced rated load with a bucket',
        id: 'W-BUCKET-LOAD',
        order: '2',
        effect: 'Warns',
        conditions: [
          { feature: ATTACHMENT, option: 'General-purpose bucket' },
          { formula: 'Rated load (rated_load_kg)', operator: '<', value: '3200' },
        ],
        message: 'The rated load with the {feature.attachment} on this boom is {lookup.rated_load} kg.',
        addFeatureKeys: ['boom'],
      })
      await addRule(page, {
        label: 'The winter package comes with the enclosed cab',
        id: 'F-WINTER-CAB',
        order: '3',
        effect: 'Sets a value',
        conditions: [{ feature: WINTER, option: YES }],
        action: { kind: 'Set a value', field: CAB, value: 'Enclosed cab' },
        message: 'The winter package comes with the enclosed cab.',
        addFeatureKeys: ['cab'],
      })
      await addRule(page, {
        label: 'The winter package comes with the cab heater',
        id: 'F-WINTER-HEATER',
        order: '4',
        effect: 'Sets a value',
        conditions: [{ feature: WINTER, option: YES }, { feature: CAB, option: 'Enclosed cab' }],
        action: { kind: 'Set a value', field: 'Cab heater (heater)', value: YES },
        message: 'The winter package comes with the cab heater.',
        removeFeatureKeys: ['Cab'],
        addFeatureKeys: ['heater'],
      })
      await addRule(page, {
        label: 'The winter package comes with front work lights',
        id: 'F-WINTER-LIGHTS',
        order: '5',
        effect: 'Sets a value',
        conditions: [{ feature: WINTER, option: YES }, { textFeature: LIGHTS, op: 'does not contain', text: 'front' }],
        action: { kind: 'Map values', field: LIGHTS, from: 'None', to: 'Front' },
        message: 'The winter package comes with front work lights.',
      })
      await addRule(page, {
        label: 'Tyres not approved for the boom are replaced',
        id: 'F-TYRES-BOOM',
        order: '6',
        effect: 'Sets a value',
        conditions: [{ lookupFeature: TYRES, lookup: 'Tyres approved for each boom (tyres_by_boom)' }],
        action: { kind: 'Default from a permitted lookup', field: TYRES, lookup: 'Tyres approved for each boom (tyres_by_boom)' },
        message: 'These tyres are not approved for this boom, so the default tyres are fitted.',
        addFeatureKeys: ['boom'],
      })
      await addRule(page, {
        label: 'Rear work lights need the enclosed cab',
        id: 'E-REAR-LIGHTS-CAB',
        order: '7',
        effect: 'Blocks',
        conditions: [{ textFeature: LIGHTS, text: 'rear' }, { feature: CAB, op: 'is not', option: 'Enclosed cab' }],
        message: 'Rear work lights mount on the cab roof and cannot be fitted to the {feature.cab}.',
      })
      await addRule(page, {
        label: 'Heavy-duty tyres cost extra',
        id: 'S-HEAVY-TYRES',
        order: '8',
        effect: 'Surcharge',
        conditions: [{ feature: TYRES, option: 'Heavy-duty' }],
        message: 'Heavy-duty tyres add {line.heavy_tyres.total}.',
      })
      await addRule(page, {
        label: 'A low net load needs rear ballast',
        id: 'W-LOW-NET-LOAD',
        order: '9',
        effect: 'Warns',
        conditions: [
          { formula: 'Rated load without the attachment (net_load_kg)', operator: '≤', value: '2600' },
          { feature: BALLAST, op: '<', number: '200' },
        ],
        message: 'Only {formula.net_load_kg} kg is left for the load. Add at least 200 kg of rear ballast.',
        addFeatureKeys: ['attachment', 'boom'],
      })
      await addRule(page, {
        label: 'Heavy-duty tyres are recommended from 400 kg of ballast',
        id: 'W-BALLAST-TYRES',
        order: '10',
        effect: 'Warns',
        conditions: [
          { formula: 'Ballast slabs (ballast_slabs)', operator: '≥', value: '4' },
          { feature: BALLAST, op: '≤', number: '500' },
          { feature: TYRES, op: 'is not', option: 'Heavy-duty' },
        ],
        message: 'Heavy-duty tyres are recommended with {formula.ballast_slabs} ballast slabs.',
      })
      await addRule(page, {
        label: '600 kg of ballast needs heavy-duty tyres',
        id: 'E-BALLAST-TYRES',
        order: '11',
        effect: 'Blocks',
        conditions: [{ feature: BALLAST, op: '≥', number: '600' }, { feature: TYRES, op: 'is not', option: 'Heavy-duty' }],
        message: '600 kg of rear ballast needs heavy-duty tyres.',
      })

      await openTab(page, 'BOM')
      await addBomLine(page, { id: 'chassis', order: '1', part: fixed('TH-CHASSIS'), unit: 'pc', quantity: { number: '1' } })
      await addBomLine(page, { id: 'boom', order: '2', part: { lookup: 'Boom parts (boom_skus)' }, unit: 'pc', quantity: { number: '1' } })
      await addBomLine(page, { id: 'attachment', order: '3', part: { lookup: 'Attachment parts (attachment_skus)' }, unit: 'pc', quantity: { number: '1' } })
      await addBomLine(page, {
        id: 'cab',
        order: '4',
        part: fixed('TH-CAB-ENCL'),
        unit: 'pc',
        quantity: { number: '1' },
        when: { feature: CAB, option: 'Enclosed cab' },
      })
      await addBomLine(page, {
        id: 'heater',
        order: '5',
        part: fixed('TH-HEATER'),
        unit: 'pc',
        quantity: { number: '1' },
        when: { feature: 'Cab heater (heater)', option: YES },
      })
      await addBomLine(page, { id: 'aux_valve', order: '6', part: fixed('TH-AUX-VALVE'), unit: 'pc', quantity: { number: '1' }, when: { feature: AUX, option: YES } })
      await addBomLine(page, {
        id: 'aux_hose',
        order: '7',
        part: fixed('TH-HOSE-M'),
        unit: 'm',
        quantity: { formula: 'Hydraulic hose length (hose_m)' },
        when: { feature: AUX, option: YES },
      })
      await addBomLine(page, { id: 'spare_hose', order: '8', part: fixed('TH-HOSE-M'), unit: 'm', quantity: { number: '5' }, when: { feature: AUX, option: YES } })
      await addBomLine(page, {
        id: 'heavy_tyres',
        order: '9',
        part: fixed('TH-TYRE-HD'),
        unit: 'pc',
        quantity: { number: '4' },
        when: { feature: TYRES, option: 'Heavy-duty' },
        rule: 'Heavy-duty tyres cost extra (S-HEAVY-TYRES)',
      })
      await addBomLine(page, {
        id: 'ballast',
        order: '10',
        part: fixed('TH-BALLAST-100'),
        unit: 'pc',
        quantity: { formula: 'Ballast slabs (ballast_slabs)' },
        when: { feature: BALLAST, op: '>', number: '0' },
      })
      await addBomLine(page, { id: 'light_front', order: '11', part: fixed('TH-LIGHT-FRONT'), unit: 'pc', quantity: { number: '1' }, when: { textFeature: LIGHTS, text: 'front' } })
      await addBomLine(page, { id: 'light_rear', order: '12', part: fixed('TH-LIGHT-REAR'), unit: 'pc', quantity: { number: '1' }, when: { textFeature: LIGHTS, text: 'rear' } })
      await addBomLine(page, { id: 'winter_kit', order: '13', part: fixed('TH-WINTER-KIT'), unit: 'pc', quantity: { number: '1' }, when: { feature: WINTER, option: YES } })

      await saveDraft(page)
      const expected = canonicalize(buildStudioReferenceDefinition({ priceKindId, currencyCode: CURRENCY, parts }))
      expect(canonicalize((await readModel(request, token, modelId)).draftDefinition)).toEqual(expected)

      await publish(page)
      await expect(page.getByText('Published v1', { exact: true })).toBeVisible()
      const saved = await readModel(request, token, modelId)
      expect(saved.hasUnpublishedChanges).toBe(false)
      const versionResponse = await apiRequest(request, 'GET', `${VERSIONS_PATH}?id=${saved.latestVersion?.id}`, { token })
      expect(versionResponse.status()).toBe(200)
      const version = await readJsonSafe<{ version: number; definition: unknown }>(versionResponse)
      expect(version?.version).toBe(1)
      expect(canonicalize(version?.definition)).toEqual(expected)
    } finally {
      await deleteModelIfExists(request, token, modelId)
      await deletePriceKindIfExists(request, token, priceKindId)
      for (const id of productIds) await deleteCatalogProductIfExists(request, token, id)
    }
  })
})
