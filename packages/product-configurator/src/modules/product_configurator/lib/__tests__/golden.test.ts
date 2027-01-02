import { definitionSchema, type ConfigurationDefinitionInput } from '../../data/validators'
import { evaluatePrice } from '../evaluator/price'
import { currencyExponent } from '../money'
import { buildReferenceDefinition, REFERENCE_PARTS } from '../referenceModel'
import { buildSummary } from '../summary'
import { validateForPublication } from '../validation'
import { PRICE_KIND_ID, structureOf } from './fixtures'
import { catalogItem, fakeCatalog, PRODUCT_ID } from './validationFixtures'

// Expected values below are worked out by hand from the reference definition, not from the engine:
// hose_m = boom * 2 + 0.5, so 20.5 m for the 10 m boom and 28.5 m for the 14 m boom. The spare hose
// adds 5 m of the same SKU. The force rule turns on auxiliary hydraulics when hose_m > 25.
// net_load_kg = rated_load_kg - attachment weight (forks 190 kg, bucket 430 kg); ballast_slabs = ballast_kg / 100.
// Standard and farm-tread tyres, no ballast and no work lights add no BOM line, so the defaults stay at three lines.

function referenceDefinition(currencyCode = 'USD', mutate?: (input: ConfigurationDefinitionInput) => void) {
  const input = buildReferenceDefinition({ currencyCode, priceKindId: PRICE_KIND_ID })
  mutate?.(input)
  return definitionSchema.parse(input)
}

function evaluate(currencyCode: string, selections: Record<string, string | number | boolean>, unitPrices: Record<string, string>) {
  const definition = referenceDefinition(currencyCode)
  const structure = structureOf(definition, selections)
  const priced = evaluatePrice({ structure, unitPrices, currencyExponent: currencyExponent(currencyCode) })
  return { definition, structure, priced }
}

function summaryOf(definition = referenceDefinition(), selections: Record<string, string | number | boolean> = {}) {
  const structure = structureOf(definition, selections)
  return buildSummary({ definition, selections: structure.selections, visibility: structure.visibility, locale: 'en' })
}

function totals(priced: ReturnType<typeof evaluatePrice>) {
  return priced.bom.map((line) => [line.bomId, line.sku, line.quantity, line.total])
}

const DEFAULT_LINES = [
  ['chassis', 'TH-CHASSIS', '1', '41250.00'],
  ['boom', 'TH-BOOM-10', '1', '6400.00'],
  ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
]
const USD_PRICES = Object.fromEntries(REFERENCE_PARTS.map((part) => [part.sku, part.unitPriceNet]))
const HOSE_TIER_1 = '7.4125'
const HOSE_TIER_2 = '6.9875'
const FULL_OPTIONS = { boom: '10', attachment: 'bucket', cab: 'enclosed', heater: true, aux_hydraulics: true }
const LONG_BOOM_HIDDEN_HEATER = { boom: '14', heater: true }
const EVERY_EXTRA = { boom: '14', attachment: 'bucket', tyres: 'heavy', ballast_kg: 600, lights: 'front rear', winter_pack: true }

describe('golden values on the reference telehandler', () => {
  it('passes every publication check, so the seeded model can be published', async () => {
    const items = Object.fromEntries(REFERENCE_PARTS.map((part) => [part.sku, catalogItem(part.sku, part.unit)]))
    const report = await validateForPublication({
      definition: buildReferenceDefinition({ currencyCode: 'USD', priceKindId: PRICE_KIND_ID }),
      productId: PRODUCT_ID,
      catalog: fakeCatalog({ items, priceKindCurrency: 'USD' }).port,
    })
    expect(report).toEqual({ ok: true, issues: [] })
  })

  it('prices the defaults (USD)', () => {
    // chassis 41250.0000 x 1 = 41250.00; boom 10 m 6400.0000 x 1 = 6400.00; forks 1180.0000 x 1 = 1180.00
    // net = 41250.00 + 6400.00 + 1180.00 = 48830.00
    const { structure, priced } = evaluate('USD', {}, USD_PRICES)
    expect(structure.forced).toEqual([])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
    ])
    expect(priced.netPrice).toBe('48830.00')
  })

  it('keeps sub-cent catalog prices until each line is rounded, with the repeated hose below the tier boundary (USD)', () => {
    // hose total = 20.5 + 5 = 25.5 m, below the 30 m tier, so the tier-1 price 7.4125 applies
    // heater 412.3350 -> 412.34 (half-up); hose 7.4125 x 20.5 = 151.95625 -> 151.96; spare 7.4125 x 5 = 37.0625 -> 37.06
    // net = 41250.00 + 6400.00 + 1625.75 + 3990.00 + 412.34 + 845.00 + 151.96 + 37.06 = 54712.11
    const { structure, priced } = evaluate('USD', FULL_OPTIONS, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_1 })
    // net_load_kg = 3500 - 430 = 3070; ballast_slabs = 0 / 100 = 0
    expect(structure.calculated).toEqual({ hose_m: 20.5, rated_load_kg: 3500, net_load_kg: 3070, ballast_slabs: 0 })
    // every option is picked by hand and hose_m = 20.5 is not above 25, so nothing is forced
    expect(structure.forced).toEqual([])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-BUCKET', '1', '1625.75'],
      ['cab', 'TH-CAB-ENCL', '1', '3990.00'],
      ['heater', 'TH-HEATER', '1', '412.34'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '20.5', '151.96'],
      ['spare_hose', 'TH-HOSE-M', '5', '37.06'],
    ])
    expect(priced.skuQuantities.find((entry) => entry.sku === 'TH-HOSE-M')).toEqual({ sku: 'TH-HOSE-M', quantity: '25.5' })
    expect(priced.netPrice).toBe('54712.11')
  })

  it('forces auxiliary hydraulics from a calculated condition, hides the heater and crosses the hose tier (USD)', () => {
    // hose_m = 14 x 2 + 0.5 = 28.5 > 25, so F-LONG-BOOM-HYDRAULICS sets aux_hydraulics to true
    // the cab stays open, so the heater is hidden and falls back to its default (false): no heater line
    // hose total = 28.5 + 5 = 33.5 m, above the 30 m tier, so the tier-2 price 6.9875 applies
    // hose 6.9875 x 28.5 = 199.14375 -> 199.14; spare 6.9875 x 5 = 34.9375 -> 34.94
    // net = 41250.00 + 9150.50 + 1180.00 + 845.00 + 199.14 + 34.94 = 52659.58
    const { structure, priced } = evaluate('USD', LONG_BOOM_HIDDEN_HEATER, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_2 })
    expect(structure.forced).toEqual([
      { featureKey: 'aux_hydraulics', ruleId: 'F-LONG-BOOM-HYDRAULICS', from: false, to: true },
    ])
    expect(structure.visibility.heater).toBe(false)
    expect(structure.selections.heater).toBe(false)
    // forks: net_load_kg = 3000 - 190 = 2810 > 2600, so no warning
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-14', '1', '9150.50'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '28.5', '199.14'],
      ['spare_hose', 'TH-HOSE-M', '5', '34.94'],
    ])
    expect(priced.skuQuantities.find((entry) => entry.sku === 'TH-HOSE-M')).toEqual({ sku: 'TH-HOSE-M', quantity: '33.5' })
    expect(priced.netPrice).toBe('52659.58')
  })

  it('reads the rated load lookup in a warning when the bucket goes on the long boom', () => {
    // rated_load_kg = 3000 for the 14 m boom, below 3200, and the attachment is the bucket
    // net_load_kg = 3000 - 430 = 2570 <= 2600 with ballast 0 < 200, so W-LOW-NET-LOAD follows
    // hose_m = 28.5 > 25 forces auxiliary hydraulics; tier-2 hose 199.14 + 34.94
    // net = 41250.00 + 9150.50 + 1625.75 + 845.00 + 199.14 + 34.94 = 53105.33
    const { structure, priced } = evaluate('USD', { boom: '14', attachment: 'bucket' }, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_2 })
    expect(structure.warnings).toEqual([
      { ruleId: 'W-BUCKET-LOAD', params: { 'feature.attachment': 'bucket', 'lookup.rated_load': 3000 } },
      { ruleId: 'W-LOW-NET-LOAD', params: { 'formula.net_load_kg': 2570 } },
    ])
    expect(structure.forced).toEqual([
      { featureKey: 'aux_hydraulics', ruleId: 'F-LONG-BOOM-HYDRAULICS', from: false, to: true },
    ])
    expect(structure.errors).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-14', '1', '9150.50'],
      ['attachment', 'TH-ATT-BUCKET', '1', '1625.75'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '28.5', '199.14'],
      ['spare_hose', 'TH-HOSE-M', '5', '34.94'],
    ])
    expect(priced.netPrice).toBe('53105.33')
  })

  it('drops the low net load warning once 200 kg of ballast is on (calculated lte, compare lt)', () => {
    // net_load_kg is still 2570 <= 2600, but ballast 200 is not below 200
    // ballast 148.5000 x 2 = 297.00; net = 53105.33 + 297.00 = 53402.33
    const selections = { boom: '14', attachment: 'bucket', ballast_kg: 200 }
    const { structure, priced } = evaluate('USD', selections, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_2 })
    expect(structure.warnings).toEqual([
      { ruleId: 'W-BUCKET-LOAD', params: { 'feature.attachment': 'bucket', 'lookup.rated_load': 3000 } },
    ])
    expect(structure.forced).toEqual([
      { featureKey: 'aux_hydraulics', ruleId: 'F-LONG-BOOM-HYDRAULICS', from: false, to: true },
    ])
    expect(structure.errors).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-14', '1', '9150.50'],
      ['attachment', 'TH-ATT-BUCKET', '1', '1625.75'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '28.5', '199.14'],
      ['spare_hose', 'TH-HOSE-M', '5', '34.94'],
      ['ballast', 'TH-BALLAST-100', '2', '297.00'],
    ])
    expect(priced.netPrice).toBe('53402.33')
  })

  it('recommends heavy-duty tyres from 400 kg of ballast (calculated gte, compare lte)', () => {
    // ballast_slabs = 400 / 100 = 4 >= 4, ballast 400 <= 500 and the tyres are standard: a warning, no error
    // ballast 148.5000 x 4 = 594.00; net = 48830.00 + 594.00 = 49424.00
    const { structure, priced } = evaluate('USD', { ballast_kg: 400 }, USD_PRICES)
    expect(structure.warnings).toEqual([{ ruleId: 'W-BALLAST-TYRES', params: { 'formula.ballast_slabs': 4 } }])
    expect(structure.errors).toEqual([])
    expect(structure.forced).toEqual([])
    expect(totals(priced)).toEqual([...DEFAULT_LINES, ['ballast', 'TH-BALLAST-100', '4', '594.00']])
    expect(priced.netPrice).toBe('49424.00')
  })

  it('still recommends heavy-duty tyres at exactly 500 kg of ballast (compare lte at its boundary)', () => {
    // ballast_slabs = 500 / 100 = 5 >= 4, ballast 500 <= 500 holds only because the comparison includes equality
    // 500 < 600, so no error; ballast 148.5000 x 5 = 742.50; net = 48830.00 + 742.50 = 49572.50
    const { structure, priced } = evaluate('USD', { ballast_kg: 500 }, USD_PRICES)
    expect(structure.warnings).toEqual([{ ruleId: 'W-BALLAST-TYRES', params: { 'formula.ballast_slabs': 5 } }])
    expect(structure.errors).toEqual([])
    expect(structure.forced).toEqual([])
    expect(totals(priced)).toEqual([...DEFAULT_LINES, ['ballast', 'TH-BALLAST-100', '5', '742.50']])
    expect(priced.netPrice).toBe('49572.50')
  })

  it('blocks 600 kg of ballast on standard tyres and accepts it on heavy-duty tyres (compare gte)', () => {
    // ballast 600 >= 600 with standard tyres: E-BALLAST-TYRES; 600 > 500, so the recommendation does not repeat
    // ballast 148.5000 x 6 = 891.00; net = 48830.00 + 891.00 = 49721.00
    const blocked = evaluate('USD', { ballast_kg: 600 }, USD_PRICES)
    expect(blocked.structure.errors).toEqual([{ ruleId: 'E-BALLAST-TYRES', params: {} }])
    expect(blocked.structure.warnings).toEqual([])
    expect(blocked.structure.forced).toEqual([])
    expect(blocked.structure.finalisable).toBe(false)
    expect(totals(blocked.priced)).toEqual([...DEFAULT_LINES, ['ballast', 'TH-BALLAST-100', '6', '891.00']])
    expect(blocked.priced.netPrice).toBe('49721.00')
    // heavy tyres 386.2500 x 4 = 1545.00; net = 49721.00 + 1545.00 = 51266.00
    const accepted = evaluate('USD', { ballast_kg: 600, tyres: 'heavy' }, USD_PRICES)
    expect(accepted.structure.errors).toEqual([])
    expect(accepted.structure.warnings).toEqual([])
    expect(accepted.structure.forced).toEqual([])
    expect(accepted.structure.finalisable).toBe(true)
    expect(totals(accepted.priced)).toEqual([
      ...DEFAULT_LINES,
      ['heavy_tyres', 'TH-TYRE-HD', '4', '1545.00'],
      ['ballast', 'TH-BALLAST-100', '6', '891.00'],
    ])
    expect(accepted.priced.netPrice).toBe('51266.00')
  })

  it('blocks rear work lights on the open canopy with an error rule (includes, neq)', () => {
    // lights "front rear" holds the tokens front and rear, and the cab stays open, so E-REAR-LIGHTS-CAB blocks
    // both light lines are still listed: front 264.0000 x 1 = 264.00; rear 238.9000 x 1 = 238.90
    // net = 48830.00 + 264.00 + 238.90 = 49332.90
    const { structure, priced } = evaluate('USD', { lights: 'front rear' }, USD_PRICES)
    expect(structure.errors).toEqual([{ ruleId: 'E-REAR-LIGHTS-CAB', params: { 'feature.cab': 'open' } }])
    expect(structure.warnings).toEqual([])
    expect(structure.forced).toEqual([])
    expect(structure.finalisable).toBe(false)
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
      ['light_front', 'TH-LIGHT-FRONT', '1', '264.00'],
      ['light_rear', 'TH-LIGHT-REAR', '1', '238.90'],
    ])
    expect(priced.netPrice).toBe('49332.90')
  })

  it('accepts rear work lights on the enclosed cab', () => {
    // the cab is enclosed, so the error rule does not hold; the cab adds 3990.00
    // net = 49332.90 + 3990.00 = 53322.90
    const { structure, priced } = evaluate('USD', { lights: 'front rear', cab: 'enclosed' }, USD_PRICES)
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(structure.forced).toEqual([])
    expect(structure.finalisable).toBe(true)
    expect(totals(priced)).toEqual([
      ...DEFAULT_LINES,
      ['cab', 'TH-CAB-ENCL', '1', '3990.00'],
      ['light_front', 'TH-LIGHT-FRONT', '1', '264.00'],
      ['light_rear', 'TH-LIGHT-REAR', '1', '238.90'],
    ])
    expect(priced.netPrice).toBe('53322.90')
  })

  it('adds the rule-bound BOM line of the heavy-duty tyre surcharge', () => {
    // heavy tyres 386.2500 x 4 = 1545.00, on the line bound to S-HEAVY-TYRES
    // net = 48830.00 + 1545.00 = 50375.00
    const { structure, priced } = evaluate('USD', { tyres: 'heavy' }, USD_PRICES)
    expect(structure.surcharges).toEqual([{ ruleId: 'S-HEAVY-TYRES', bomId: 'heavy_tyres', params: {} }])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(structure.forced).toEqual([])
    expect(structure.bom.find((line) => line.bomId === 'heavy_tyres')?.ruleId).toBe('S-HEAVY-TYRES')
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
      ['heavy_tyres', 'TH-TYRE-HD', '4', '1545.00'],
    ])
    expect(priced.netPrice).toBe('50375.00')
  })

  it('chains the winter package: the forced cab shows the heater, which the next rule turns on, and a map adds front lights', () => {
    // F-WINTER-CAB sets the cab to enclosed; that makes the heater visible, so F-WINTER-HEATER sets it in the next pass
    // F-WINTER-LIGHTS maps lights none -> front (lights does not include the token front)
    // heater 412.3350 -> 412.34; front lights 264.00; block heater kit 312.4050 -> 312.41 (half-up)
    // net = 41250.00 + 6400.00 + 1180.00 + 3990.00 + 412.34 + 264.00 + 312.41 = 53808.75
    const { structure, priced } = evaluate('USD', { winter_pack: true }, USD_PRICES)
    expect(structure.forced).toEqual([
      { featureKey: 'cab', ruleId: 'F-WINTER-CAB', from: 'open', to: 'enclosed' },
      { featureKey: 'lights', ruleId: 'F-WINTER-LIGHTS', from: 'none', to: 'front' },
      { featureKey: 'heater', ruleId: 'F-WINTER-HEATER', from: false, to: true },
    ])
    expect(structure.visibility.heater).toBe(true)
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
      ['cab', 'TH-CAB-ENCL', '1', '3990.00'],
      ['heater', 'TH-HEATER', '1', '412.34'],
      ['light_front', 'TH-LIGHT-FRONT', '1', '264.00'],
      ['winter_kit', 'TH-WINTER-KIT', '1', '312.41'],
    ])
    expect(priced.netPrice).toBe('53808.75')
  })

  it('adds the winter package to lights that already include the front pair without changing them', () => {
    // lights "front rear" includes front, so F-WINTER-LIGHTS does not hold; the forced enclosed cab clears the rear lights error
    // this result alone does not prove not_includes: the map has no entry for "front rear", so the lights would stay either way
    // the false branch of not_includes is asserted directly in conditions.test.ts, a map without an entry in structure.test.ts
    // net = 53808.75 + rear lights 238.90 = 54047.65
    const { structure, priced } = evaluate('USD', { winter_pack: true, lights: 'front rear' }, USD_PRICES)
    expect(structure.forced).toEqual([
      { featureKey: 'cab', ruleId: 'F-WINTER-CAB', from: 'open', to: 'enclosed' },
      { featureKey: 'heater', ruleId: 'F-WINTER-HEATER', from: false, to: true },
    ])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ...DEFAULT_LINES,
      ['cab', 'TH-CAB-ENCL', '1', '3990.00'],
      ['heater', 'TH-HEATER', '1', '412.34'],
      ['light_front', 'TH-LIGHT-FRONT', '1', '264.00'],
      ['light_rear', 'TH-LIGHT-REAR', '1', '238.90'],
      ['winter_kit', 'TH-WINTER-KIT', '1', '312.41'],
    ])
    expect(priced.netPrice).toBe('54047.65')
  })

  it('offers farm-tread tyres on the 10 m boom from the permitted lookup, at no extra cost', () => {
    // the row for boom 10 permits standard, agri and heavy; farm tread has no BOM line
    // net = 41250.00 + 6400.00 + 1180.00 = 48830.00
    const { structure, priced } = evaluate('USD', { tyres: 'agri' }, USD_PRICES)
    expect(structure.availability.tyres).toEqual({ allowedValues: ['standard', 'agri', 'heavy'] })
    expect(structure.selections.tyres).toBe('agri')
    expect(structure.forced).toEqual([])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual(DEFAULT_LINES)
    expect(priced.netPrice).toBe('48830.00')
  })

  it('replaces farm-tread tyres on the 14 m boom with the lookup default (not_in_lookup, lookup_default)', () => {
    // the row for boom 14 permits standard and heavy only, so F-TYRES-BOOM sets the row default: standard
    // hose_m = 28.5 > 25 also forces auxiliary hydraulics; standard tyres have no BOM line
    // net = 41250.00 + 9150.50 + 1180.00 + 845.00 + 199.14 + 34.94 = 52659.58 (same lines as the long-boom scenario)
    const { structure, priced } = evaluate('USD', { boom: '14', tyres: 'agri' }, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_2 })
    expect(structure.availability.tyres).toEqual({ allowedValues: ['standard', 'heavy'] })
    expect(structure.forced).toEqual([
      { featureKey: 'aux_hydraulics', ruleId: 'F-LONG-BOOM-HYDRAULICS', from: false, to: true },
      { featureKey: 'tyres', ruleId: 'F-TYRES-BOOM', from: 'agri', to: 'standard' },
    ])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-14', '1', '9150.50'],
      ['attachment', 'TH-ATT-FORKS', '1', '1180.00'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '28.5', '199.14'],
      ['spare_hose', 'TH-HOSE-M', '5', '34.94'],
    ])
    expect(priced.netPrice).toBe('52659.58')
  })

  it('counts ballast slabs from the number feature and reads one formula inside another', () => {
    // ballast_slabs = 300 / 100 = 3; net_load_kg = rated_load_kg 3500 - bucket 430 = 3070
    // bucket 1625.75; ballast 148.5000 x 3 = 445.50
    // net = 41250.00 + 6400.00 + 1625.75 + 445.50 = 49721.25
    const { structure, priced } = evaluate('USD', { attachment: 'bucket', ballast_kg: 300 }, USD_PRICES)
    expect(structure.calculated).toEqual({ hose_m: 20.5, rated_load_kg: 3500, net_load_kg: 3070, ballast_slabs: 3 })
    // rated load 3500 is not below 3200, net load 3070 > 2600 and 3 slabs < 4: no warning
    expect(structure.forced).toEqual([])
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-10', '1', '6400.00'],
      ['attachment', 'TH-ATT-BUCKET', '1', '1625.75'],
      ['ballast', 'TH-BALLAST-100', '3', '445.50'],
    ])
    expect(priced.netPrice).toBe('49721.25')
  })

  it('prices every extra together on the long boom (USD)', () => {
    // forced: hose_m = 28.5 > 25 -> auxiliary hydraulics; winter package -> enclosed cab, then heater; lights already include front
    // calculated: rated_load_kg = 3000; net_load_kg = 3000 - 430 = 2570; ballast_slabs = 600 / 100 = 6
    // warning: bucket with rated_load_kg 3000 < 3200; no error because the cab is enclosed
    // heater 412.3350 -> 412.34; hose 6.9875 x 28.5 = 199.14375 -> 199.14; spare 6.9875 x 5 = 34.9375 -> 34.94
    // heavy tyres 386.2500 x 4 = 1545.00; ballast 148.5000 x 6 = 891.00; block heater kit 312.4050 -> 312.41
    // net = 41250.00 + 9150.50 + 1625.75 + 3990.00 + 412.34 + 845.00 + 199.14 + 34.94
    //     + 1545.00 + 891.00 + 264.00 + 238.90 + 312.41 = 60758.98
    const { structure, priced } = evaluate('USD', EVERY_EXTRA, { ...USD_PRICES, 'TH-HOSE-M': HOSE_TIER_2 })
    expect(structure.forced).toEqual([
      { featureKey: 'aux_hydraulics', ruleId: 'F-LONG-BOOM-HYDRAULICS', from: false, to: true },
      { featureKey: 'cab', ruleId: 'F-WINTER-CAB', from: 'open', to: 'enclosed' },
      { featureKey: 'heater', ruleId: 'F-WINTER-HEATER', from: false, to: true },
    ])
    expect(structure.calculated).toEqual({ hose_m: 28.5, rated_load_kg: 3000, net_load_kg: 2570, ballast_slabs: 6 })
    expect(structure.errors).toEqual([])
    expect(structure.warnings).toEqual([
      { ruleId: 'W-BUCKET-LOAD', params: { 'feature.attachment': 'bucket', 'lookup.rated_load': 3000 } },
    ])
    expect(structure.surcharges).toEqual([{ ruleId: 'S-HEAVY-TYRES', bomId: 'heavy_tyres', params: {} }])
    expect(totals(priced)).toEqual([
      ['chassis', 'TH-CHASSIS', '1', '41250.00'],
      ['boom', 'TH-BOOM-14', '1', '9150.50'],
      ['attachment', 'TH-ATT-BUCKET', '1', '1625.75'],
      ['cab', 'TH-CAB-ENCL', '1', '3990.00'],
      ['heater', 'TH-HEATER', '1', '412.34'],
      ['aux_valve', 'TH-AUX-VALVE', '1', '845.00'],
      ['aux_hose', 'TH-HOSE-M', '28.5', '199.14'],
      ['spare_hose', 'TH-HOSE-M', '5', '34.94'],
      ['heavy_tyres', 'TH-TYRE-HD', '4', '1545.00'],
      ['ballast', 'TH-BALLAST-100', '6', '891.00'],
      ['light_front', 'TH-LIGHT-FRONT', '1', '264.00'],
      ['light_rear', 'TH-LIGHT-REAR', '1', '238.90'],
      ['winter_kit', 'TH-WINTER-KIT', '1', '312.41'],
    ])
    expect(priced.netPrice).toBe('60758.98')
  })

  it('rounds every line to whole yen (JPY, 0 decimals)', () => {
    // bucket 243862.5000 -> 243863; heater 61850.4999 -> 61850
    // hose 1111.8750 x 20.5 = 22793.4375 -> 22793; spare 1111.8750 x 5 = 5559.375 -> 5559
    // net = 6187500 + 960000 + 243863 + 598500 + 61850 + 126750 + 22793 + 5559 = 8206815
    const { priced } = evaluate('JPY', FULL_OPTIONS, {
      'TH-CHASSIS': '6187500.0000',
      'TH-BOOM-10': '960000.0000',
      'TH-ATT-BUCKET': '243862.5000',
      'TH-CAB-ENCL': '598500.0000',
      'TH-HEATER': '61850.4999',
      'TH-AUX-VALVE': '126750.0000',
      'TH-HOSE-M': '1111.8750',
    })
    expect(priced.currencyExponent).toBe(0)
    expect(priced.bom.map((line) => line.total)).toEqual(['6187500', '960000', '243863', '598500', '61850', '126750', '22793', '5559'])
    expect(priced.netPrice).toBe('8206815')
  })

  it('rounds every line to three decimals (KWD)', () => {
    // boom 14 m 2806.2505 -> 2806.251; valve 259.1255 -> 259.126
    // hose 2.1435 x 28.5 = 61.08975 -> 61.090; spare 2.1435 x 5 = 10.7175 -> 10.718
    // net = 12650.000 + 2806.251 + 361.875 + 259.126 + 61.090 + 10.718 = 16149.060
    const { priced } = evaluate('KWD', LONG_BOOM_HIDDEN_HEATER, {
      'TH-CHASSIS': '12650.0000',
      'TH-BOOM-14': '2806.2505',
      'TH-ATT-FORKS': '361.8750',
      'TH-AUX-VALVE': '259.1255',
      'TH-HOSE-M': '2.1435',
    })
    expect(priced.currencyExponent).toBe(3)
    expect(priced.bom.map((line) => line.total)).toEqual(['12650.000', '2806.251', '361.875', '259.126', '61.090', '10.718'])
    expect(priced.netPrice).toBe('16149.060')
  })
})

describe('summary of the reference telehandler', () => {
  it('follows feature order with units and leaves out false booleans and features outside the summary', () => {
    expect(summaryOf()).toBe(
      'Boom length: 10 m; Attachment: Pallet forks; Cab: Open ROPS canopy; Tyres: Standard tread; Rear ballast: 0 kg; Work lights: None',
    )
  })

  it('shows true booleans as their label', () => {
    expect(summaryOf(referenceDefinition(), FULL_OPTIONS)).toBe(
      'Boom length: 10 m; Attachment: General-purpose bucket; Cab: Enclosed cab; Cab heater; Auxiliary hydraulics; Tyres: Standard tread; Rear ballast: 0 kg; Work lights: None',
    )
  })

  it('shows a forced boolean and leaves out a hidden one', () => {
    expect(summaryOf(referenceDefinition(), LONG_BOOM_HIDDEN_HEATER)).toBe(
      'Boom length: 14 m; Attachment: Pallet forks; Cab: Open ROPS canopy; Auxiliary hydraulics; Tyres: Standard tread; Rear ballast: 0 kg; Work lights: None',
    )
  })

  it('shows forced values, a number with its unit and an option label that holds two tokens', () => {
    expect(summaryOf(referenceDefinition(), EVERY_EXTRA)).toBe(
      'Boom length: 14 m; Attachment: General-purpose bucket; Cab: Enclosed cab; Cab heater; Auxiliary hydraulics; Tyres: Heavy-duty; Rear ballast: 600 kg; Work lights: Front and rear; Winter package',
    )
  })

  it('cuts at 1000 characters after the last whole entry', () => {
    // "Boom length: 10 m" is 17 characters and "; Attachment: " adds 14
    // a 969-character label gives exactly 17 + 14 + 969 = 1000, so the entry stays and the next one is cut
    // a 970-character label gives 1001, so the summary stops after the boom
    const withAttachmentLabel = (length: number) =>
      referenceDefinition('USD', (input) => {
        const attachment = input.features.find((feature) => feature.key === 'attachment')
        const forks = attachment?.options?.find((option) => option.value === 'forks')
        if (forks) forks.label = 'x'.repeat(length)
      })
    const atLimit = summaryOf(withAttachmentLabel(969))
    expect(atLimit).toBe(`Boom length: 10 m; Attachment: ${'x'.repeat(969)}`)
    expect(atLimit).toHaveLength(1000)
    expect(summaryOf(withAttachmentLabel(970))).toBe('Boom length: 10 m')
  })
})
