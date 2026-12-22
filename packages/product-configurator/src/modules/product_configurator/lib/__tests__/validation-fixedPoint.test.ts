import type { ConfigurationDefinitionInput } from '../../data/validators'
import { MAX_SETTLE_PASSES } from '../evaluator/structure'
import { choiceFeature, setRule } from './fixtures'
import { validate } from './validationFixtures'

function onlyFeatures(input: ConfigurationDefinitionInput, features: ConfigurationDefinitionInput['features']) {
  input.features = features
  input.formulas = []
  input.lookups = []
  input.bom = []
}

function chain(length: number) {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, length + 1)
  return (input: ConfigurationDefinitionInput) => {
    onlyFeatures(input, keys.map((key, index) => choiceFeature(key, index + 1)))
    input.rules = keys
      .slice(0, length)
      .map((key, index) =>
        setRule(`CHAIN-${index}`, length - index, { featureKey: key, value: 'y' }, { featureKey: keys[index + 1], value: 'y' }),
      )
  }
}

describe('validateForPublication: fixed_point', () => {
  it('accepts force rules that settle within the pass limit, including a rule that corrects its own target', async () => {
    expect((await validate(chain(MAX_SETTLE_PASSES))).ok).toBe(true)
    const report = await validate((input) => {
      input.rules = [
        {
          id: 'SEAL',
          effect: 'force',
          when: [{ kind: 'not_in_lookup', featureKey: 'seal', lookupKey: 'seals_by_motor', keyedBy: 'motor' }],
          action: { kind: 'lookup_default', featureKey: 'seal', lookupKey: 'seals_by_motor', keyedBy: 'motor' },
          messageTemplate: '',
          featureKeys: ['seal'],
          order: 1,
        },
      ]
    })
    expect(report.ok).toBe(true)
  })

  it('reports rules that need more passes than the evaluator allows', async () => {
    const report = await validate(chain(MAX_SETTLE_PASSES + 1))
    expect(report.issues).toHaveLength(1)
    expect(report.issues[0]).toMatchObject({ check: 'fixed_point', code: 'fixed_point_not_reached' })
    expect(report.issues[0].refs).toContainEqual({ kind: 'feature', key: 'e' })
  })

  it('reports rules that oscillate through visibleWhen', async () => {
    const report = await validate((input) => {
      onlyFeatures(input, [choiceFeature('a', 1), { ...choiceFeature('b', 2), visibleWhen: [{ kind: 'compare', featureKey: 'a', op: 'eq', value: 'x' }] }])
      input.rules = [
        setRule('TO_Y', 1, { featureKey: 'b', value: 'y' }, { featureKey: 'a', value: 'y' }),
        setRule('TO_X', 2, { featureKey: 'b', value: 'x' }, { featureKey: 'a', value: 'x' }),
      ]
    })
    expect(report.issues.map((issue) => [issue.check, issue.code, issue.params])).toEqual([
      ['fixed_point', 'fixed_point_not_reached', { ruleIds: ['TO_X', 'TO_Y'], featureKeys: ['a', 'b'] }],
    ])
  })

  it('reports rules that oscillate through a calculated condition', async () => {
    const report = await validate((input) => {
      onlyFeatures(input, [
        { key: 'n', label: 'N', type: 'number', min: 0, max: 1, step: 1, default: 0, order: 1, inSummary: false },
        { ...choiceFeature('b', 2), visibleWhen: [{ kind: 'calculated', formulaKey: 'level', op: 'lt', value: 1 }] },
      ])
      input.formulas = [{ key: 'level', expr: { kind: 'feature', featureKey: 'n' } }]
      input.rules = [
        setRule('UP', 1, { featureKey: 'b', value: 'y' }, { featureKey: 'n', value: 1 }),
        setRule('DOWN', 2, { featureKey: 'b', value: 'x' }, { featureKey: 'n', value: 0 }),
      ]
    })
    expect(report.issues.map((issue) => [issue.check, issue.code])).toEqual([['fixed_point', 'fixed_point_not_reached']])
  })

  type NumberFeature = Extract<ConfigurationDefinitionInput['features'][number], { type: 'number' }>
  type Condition = ConfigurationDefinitionInput['rules'][number]['when'][number]

  const SQUARE_BAND: Condition[] = [
    { kind: 'calculated', formulaKey: 'square', op: 'gt', value: 20 },
    { kind: 'calculated', formulaKey: 'square', op: 'lt', value: 30 },
  ]

  function numberFeature(bounds: Pick<NumberFeature, 'min' | 'max' | 'step' | 'default'>): NumberFeature {
    return { key: 'n', label: 'N', type: 'number', order: 10, inSummary: false, ...bounds }
  }

  /** A chain that needs every settle pass, started one pass late by `startWhen`, so it fails only where `startWhen` holds. */
  function chainStartedBy(
    input: ConfigurationDefinitionInput,
    number: NumberFeature,
    startWhen: Condition[],
    extraFeatures: ConfigurationDefinitionInput['features'] = [],
  ) {
    chain(MAX_SETTLE_PASSES)(input)
    input.features = [number, ...input.features, ...extraFeatures]
    input.formulas = [
      { key: 'square', expr: { kind: 'op', op: '*', left: { kind: 'feature', featureKey: 'n' }, right: { kind: 'feature', featureKey: 'n' } } },
    ]
    input.rules.push({
      id: 'START',
      effect: 'force',
      when: startWhen,
      action: { kind: 'set', featureKey: 'a', value: 'y' },
      messageTemplate: '',
      featureKeys: ['a'],
      order: MAX_SETTLE_PASSES + 1,
    })
  }

  const NOT_SETTLING = [['fixed_point', 'fixed_point_not_reached', { ruleIds: ['CHAIN-2'], featureKeys: ['d'] }]]
  const issuesOf = (report: Awaited<ReturnType<typeof validate>>) => report.issues.map((issue) => [issue.check, issue.code, issue.params])
  const integerRange = numberFeature({ min: 0, max: 10, step: 1, default: 0 })

  it('tries every step of a bounded number read through a calculated condition', async () => {
    const report = await validate((input) => chainStartedBy(input, integerRange, SQUARE_BAND))
    expect(issuesOf(report)).toEqual(NOT_SETTLING)
  })

  it('samples interior values of a number when the combinations exceed the run budget', async () => {
    const wide = (key: string, order: number) => ({
      key,
      label: key.toUpperCase(),
      type: 'choice' as const,
      options: Array.from({ length: 8 }, (_, position) => ({ value: `v${position}`, label: `V${position}`, order: position + 1 })),
      default: 'v0',
      order,
      inSummary: false,
    })
    const report = await validate((input) => {
      chainStartedBy(
        input,
        numberFeature({ min: 0, max: 100, step: 1, default: 0 }),
        [
          { kind: 'calculated', formulaKey: 'square', op: 'gt', value: 2450 },
          { kind: 'calculated', formulaKey: 'square', op: 'lt', value: 2550 },
        ],
        [wide('w1', 3), wide('w2', 4)],
      )
      input.rules.push(setRule('W1', 3, { featureKey: 'w1', value: 'v1' }, { featureKey: 'w2', value: 'v2' }))
    })
    expect(issuesOf(report)).toEqual(NOT_SETTLING)
  })

  it('keeps the default of a number without a step, which runtime accepts at any value', async () => {
    const report = await validate((input) =>
      chainStartedBy(input, numberFeature({ min: 0, max: 1, default: 0.5 }), [{ kind: 'compare', featureKey: 'n', op: 'eq', value: 0.5 }]),
    )
    expect(issuesOf(report)).toEqual(NOT_SETTLING)
  })

  it('never tries a value past the maximum when the step does not divide the range', async () => {
    const report = await validate((input) =>
      chainStartedBy(input, numberFeature({ min: 0, max: 3, step: 2, default: 0 }), [{ kind: 'compare', featureKey: 'n', op: 'eq', value: 4 }]),
    )
    expect(issuesOf(report).filter(([check]) => check === 'fixed_point')).toEqual([])
  })

  it('builds the grid of a step written in exponent notation exactly', async () => {
    const report = await validate((input) =>
      chainStartedBy(input, numberFeature({ min: 0, max: 0.000001, step: 0.0000001, default: 0 }), [
        { kind: 'compare', featureKey: 'n', op: 'eq', value: 0.0000005 },
      ]),
    )
    expect(issuesOf(report)).toEqual(NOT_SETTLING)
  })
})
