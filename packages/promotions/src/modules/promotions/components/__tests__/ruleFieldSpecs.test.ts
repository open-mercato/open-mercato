import { BENEFIT_FIELD_SPECS, RULE_FIELD_SPECS } from '../ruleFieldSpecs'

describe('RULE_FIELD_SPECS net-amount labelling', () => {
  it('labels the row_total value as net and explains the basis', () => {
    const valueSpec = RULE_FIELD_SPECS.row_total.find((spec) => spec.key === 'value')
    expect(valueSpec).toMatchObject({
      labelKey: 'promotions.fields.rowTotalValue',
      labelFallback: 'Value (net)',
      hintKey: 'promotions.fields.netAmountHint',
    })
  })

  it('keeps order_value on its own tax-inclusive switch instead of the net hint', () => {
    const valueSpec = RULE_FIELD_SPECS.order_value.find((spec) => spec.key === 'value')
    expect(valueSpec?.hintKey).toBeUndefined()
    expect(RULE_FIELD_SPECS.order_value.some((spec) => spec.key === 'taxInclusive')).toBe(true)
  })
})

describe('deliveryMethodCode field', () => {
  it.each([
    ['delivery_method rule', RULE_FIELD_SPECS.delivery_method],
    ['delivery_discount benefit', BENEFIT_FIELD_SPECS.delivery_discount],
  ])('carries the shipping-method code hint on the %s', (_name, specs) => {
    expect(specs.find((spec) => spec.key === 'deliveryMethodCode')).toMatchObject({
      kind: 'text',
      labelKey: 'promotions.fields.deliveryMethodCode',
      hintKey: 'promotions.fields.deliveryMethodCodeHint',
    })
  })

  it('offers no max discount on a delivery_discount (bounded by the delivery cost)', () => {
    expect(BENEFIT_FIELD_SPECS.delivery_discount.map((spec) => spec.key)).toEqual(['deliveryMethodCode', 'discountType', 'value'])
  })
})
