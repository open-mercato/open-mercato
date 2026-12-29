/** @jest-environment node */
import {
  FLOAT_CUSTOM_FIELD_ERROR,
  INTEGER_CUSTOM_FIELD_ERROR,
  MAX_CUSTOM_FIELD_KEYS_PER_RECORD,
  MAX_CUSTOM_FIELD_REGEX_PATTERN_LENGTH,
  MAX_CUSTOM_FIELD_REGEX_INPUT_LENGTH,
  TOO_MANY_CUSTOM_FIELDS_ERROR,
  UNKNOWN_CUSTOM_FIELD_ERROR,
  validateValuesAgainstDefs,
} from '../validation'

describe('validateValuesAgainstDefs', () => {
  const staticSelect = {
    key: 'status',
    kind: 'select',
    configJson: { options: ['open', { value: 'closed', label: 'Closed' }, 5] },
  }

  it('rejects values outside a static select even without configured validation rules', () => {
    expect(validateValuesAgainstDefs({ status: 'Closed' }, [staticSelect])).toEqual({
      ok: false,
      fieldErrors: { cf_status: 'entities.customFields.validation.invalidOption' },
    })
  })

  it('checks every supplied selection while accepting stored values and numeric options', () => {
    const multiSelect = { ...staticSelect, configJson: { ...staticSelect.configJson, multi: true } }
    expect(validateValuesAgainstDefs({ status: ['open', 'unknown'] }, [multiSelect]).ok).toBe(false)
    expect(validateValuesAgainstDefs({ status: ['open', 'closed', 5, '5'] }, [multiSelect]).ok).toBe(true)
    expect(validateValuesAgainstDefs({ status: ['open', 'closed'] }, [staticSelect]).ok).toBe(true)
  })

  it('preserves empty selections and remotely supplied options', () => {
    const remoteSelect = { ...staticSelect, configJson: { ...staticSelect.configJson, optionsUrl: '/api/options' } }
    expect(validateValuesAgainstDefs({ status: 'remote-choice' }, [remoteSelect]).ok).toBe(true)
    expect(validateValuesAgainstDefs({}, [staticSelect]).ok).toBe(true)
    expect(validateValuesAgainstDefs({ status: null }, [staticSelect]).ok).toBe(true)
    expect(validateValuesAgainstDefs({ status: [] }, [staticSelect]).ok).toBe(true)
  })

  it('validates required and integer/float comparisons', () => {
    const defs = [
      { key: 'a', kind: 'integer', configJson: { validation: [ { rule: 'required', message: 'a required' }, { rule: 'integer', message: 'a int' }, { rule: 'gte', param: 1, message: 'a >= 1' } ] } },
      { key: 'b', kind: 'float', configJson: { validation: [ { rule: 'float', message: 'b float' }, { rule: 'lt', param: 10, message: 'b < 10' } ] } },
    ]

    // Empty a should fail required
    let r = validateValuesAgainstDefs({}, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_a']).toBe('a required')

    // Non-integer a should fail integer
    r = validateValuesAgainstDefs({ a: 1.2 }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_a']).toBe('a int')

    // Too-small a should fail gte
    r = validateValuesAgainstDefs({ a: 0 }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_a']).toBe('a >= 1')

    // b too large should fail lt
    r = validateValuesAgainstDefs({ a: 2, b: 11 }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_b']).toBe('b < 10')

    // Both valid
    r = validateValuesAgainstDefs({ a: 2, b: 9.5 }, defs as any)
    expect(r.ok).toBe(true)
    expect(Object.keys(r.fieldErrors).length).toBe(0)
  })

  it('applies the integer/float check by field kind when no rule is configured (issue #13538)', () => {
    const defs = [
      { key: 'qa_int', kind: 'integer', configJson: {} },
      { key: 'qa_float', kind: 'float', configJson: { validation: [] } },
    ]

    expect(validateValuesAgainstDefs({ qa_int: 22.2 }, defs).fieldErrors).toEqual({
      cf_qa_int: INTEGER_CUSTOM_FIELD_ERROR,
    })
    expect(validateValuesAgainstDefs({ qa_int: 'asd' }, defs).fieldErrors).toEqual({
      cf_qa_int: INTEGER_CUSTOM_FIELD_ERROR,
    })
    expect(validateValuesAgainstDefs({ qa_float: 'asd' }, defs).fieldErrors).toEqual({
      cf_qa_float: FLOAT_CUSTOM_FIELD_ERROR,
    })
    expect(validateValuesAgainstDefs({ qa_int: 22, qa_float: 22.2 }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qa_int: '22', qa_float: '2.5' }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qa_int: null, qa_float: '' }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qa_int: [1, 2.5] }, defs).ok).toBe(false)
  })

  it('keeps an explicitly configured integer rule message instead of the implicit one', () => {
    const defs = [
      { key: 'qa_int', kind: 'integer', configJson: { validation: [{ rule: 'integer', message: 'custom int' }] } },
    ]
    expect(validateValuesAgainstDefs({ qa_int: 1.5 }, defs).fieldErrors).toEqual({ cf_qa_int: 'custom int' })
  })

  it('validates regex and eq/ne', () => {
    const defs = [
      { key: 'code', kind: 'text', configJson: { validation: [ { rule: 'regex', param: '^[a-z0-9_-]+$', message: 'bad code' } ] } },
      { key: 'status', kind: 'select', configJson: { validation: [ { rule: 'eq', param: 'open', message: 'must be open' } ] } },
    ]
    let r = validateValuesAgainstDefs({ code: 'Bad!' }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_code']).toBe('bad code')
    r = validateValuesAgainstDefs({ code: 'ok', status: 'closed' }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_status']).toBe('must be open')
    r = validateValuesAgainstDefs({ code: 'ok', status: 'open' }, defs as any)
    expect(r.ok).toBe(true)
  })

  it('compares eq/ne by numeric value on integer and float fields', () => {
    const defs = [
      { key: 'qty', kind: 'integer', configJson: { validation: [ { rule: 'eq', param: '5', message: 'qty must be 5' } ] } },
      { key: 'ratio', kind: 'float', configJson: { validation: [ { rule: 'ne', param: '0.5', message: 'ratio must not be 0.5' } ] } },
    ]
    let r = validateValuesAgainstDefs({ qty: 5, ratio: 0.25 }, defs)
    expect(r.ok).toBe(true)
    r = validateValuesAgainstDefs({ qty: 4 }, defs)
    expect(r.fieldErrors['cf_qty']).toBe('qty must be 5')
    r = validateValuesAgainstDefs({ ratio: 0.5 }, defs)
    expect(r.fieldErrors['cf_ratio']).toBe('ratio must not be 0.5')

    const numericParamDefs = [
      { key: 'qty', kind: 'integer', configJson: { validation: [ { rule: 'ne', param: 5, message: 'qty must not be 5' } ] } },
    ]
    r = validateValuesAgainstDefs({ qty: '5' }, numericParamDefs)
    expect(r.fieldErrors['cf_qty']).toBe('qty must not be 5')
    r = validateValuesAgainstDefs({ qty: '6' }, numericParamDefs)
    expect(r.ok).toBe(true)
  })

  it('normalizes numeric strings and skips blank values for eq/ne on numeric fields', () => {
    const defs = [
      { key: 'qty', kind: 'integer', configJson: { validation: [ { rule: 'eq', param: ' 5.0 ', message: 'qty must be 5' } ] } },
    ]
    expect(validateValuesAgainstDefs({ qty: 5 }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qty: '5' }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qty: '' }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ qty: null }, defs).ok).toBe(true)

    const nonNumericParamDefs = [
      { key: 'qty', kind: 'integer', configJson: { validation: [ { rule: 'eq', param: 'five', message: 'qty must be five' } ] } },
    ]
    expect(validateValuesAgainstDefs({ qty: 5 }, nonNumericParamDefs).fieldErrors['cf_qty']).toBe('qty must be five')
  })

  it('keeps eq/ne strict on non-numeric fields', () => {
    const defs = [
      { key: 'code', kind: 'text', configJson: { validation: [ { rule: 'eq', param: '05', message: 'code must be 05' } ] } },
    ]
    expect(validateValuesAgainstDefs({ code: '05' }, defs).ok).toBe(true)
    expect(validateValuesAgainstDefs({ code: '5' }, defs).fieldErrors['cf_code']).toBe('code must be 05')
  })

  it('applies value rules per-element for multi-value (array) fields', () => {
    const defs = [
      { key: 'labels', kind: 'text', configJson: { validation: [ { rule: 'regex', param: '^[a-z0-9_-]+$', message: 'Labels must be slug-like' } ] } },
    ]

    // Multiple slug-like labels must pass — the regex is checked per element,
    // not against the comma-joined string representation (issue #2650).
    let r = validateValuesAgainstDefs({ labels: ['frontend', 'backend', 'ops'] }, defs as any)
    expect(r.ok).toBe(true)
    expect(Object.keys(r.fieldErrors).length).toBe(0)

    // A single slug-like label still passes.
    r = validateValuesAgainstDefs({ labels: ['frontend'] }, defs as any)
    expect(r.ok).toBe(true)

    // Any non-conforming element fails the whole field.
    r = validateValuesAgainstDefs({ labels: ['frontend', 'Not Valid!'] }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_labels']).toBe('Labels must be slug-like')

    // An empty array is treated as empty (no value rules apply).
    r = validateValuesAgainstDefs({ labels: [] }, defs as any)
    expect(r.ok).toBe(true)
  })

  it('enforces required on multi-value fields by array emptiness, not per-element', () => {
    const defs = [
      { key: 'labels', kind: 'text', configJson: { validation: [ { rule: 'required', message: 'labels required' } ] } },
    ]
    let r = validateValuesAgainstDefs({ labels: [] }, defs as any)
    expect(r.ok).toBe(false)
    expect(r.fieldErrors['cf_labels']).toBe('labels required')

    r = validateValuesAgainstDefs({ labels: ['frontend', 'backend'] }, defs as any)
    expect(r.ok).toBe(true)
  })

  it('evaluates dangerous backtracking regex rules in bounded time', () => {
    const defs = [
      {
        key: 'eu_vat_number',
        kind: 'text',
        configJson: {
          validation: [
            {
              rule: 'regex',
              param: '^(GB|FR|DE|IT|ES|PL|NL|BE|SE|AT|DK|FI|PT|IE|GR|CZ|RO|HU|SK|BG|HR|SI|LT|LV|EE|LU|MT|CY)?([0-9A-Za-z]+)*$',
              message: 'bad vat',
            },
          ],
        },
      },
    ]

    const startedAt = Date.now()
    const result = validateValuesAgainstDefs(
      { eu_vat_number: `${'A'.repeat(64)}!` },
      defs as any,
    )

    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(result.ok).toBe(false)
    expect(result.fieldErrors['cf_eu_vat_number']).toBe('bad vat')
  })

  it('fails closed for unsupported regex syntax', () => {
    const defs = [
      {
        key: 'code',
        kind: 'text',
        configJson: {
          validation: [
            { rule: 'regex', param: '(?=safe)safe', message: 'unsupported regex' },
          ],
        },
      },
    ]

    const result = validateValuesAgainstDefs({ code: 'safe' }, defs as any)

    expect(result.ok).toBe(false)
    expect(result.fieldErrors['cf_code']).toBe('unsupported regex')
  })

  it('fails closed before testing oversized regex input values', () => {
    const defs = [
      {
        key: 'body',
        kind: 'multiline',
        configJson: {
          validation: [
            { rule: 'regex', param: '^a+$', message: 'body too large' },
          ],
        },
      },
    ]

    const result = validateValuesAgainstDefs(
      { body: 'a'.repeat(MAX_CUSTOM_FIELD_REGEX_INPUT_LENGTH + 1) },
      defs as any,
    )

    expect(result.ok).toBe(false)
    expect(result.fieldErrors['cf_body']).toBe('body too large')
  })

  it('rejects values for undeclared keys only when rejectUndeclaredKeys is set', () => {
    const defs = [{ key: 'priority', kind: 'integer', configJson: {} }]
    const strict = validateValuesAgainstDefs({ priority: 1, undeclared: 'x' }, defs as any, {
      rejectUndeclaredKeys: true,
    })

    expect(strict.ok).toBe(false)
    expect(strict.fieldErrors.cf_undeclared).toBe(UNKNOWN_CUSTOM_FIELD_ERROR)
  })

  it('persists undeclared keys by default (trusted command writes)', () => {
    const defs = [{ key: 'priority', kind: 'integer', configJson: {} }]
    const result = validateValuesAgainstDefs({ priority: 1, undeclared: 'x' }, defs as any)

    expect(result.ok).toBe(true)
  })

  it('ignores undefined keys even in strict mode', () => {
    const defs = [{ key: 'priority', kind: 'integer', configJson: {} }]
    const result = validateValuesAgainstDefs({ priority: 1, undeclared: undefined }, defs as any, {
      rejectUndeclaredKeys: true,
    })

    expect(result.ok).toBe(true)
  })

  it('rejects payloads with too many custom field keys', () => {
    const values: Record<string, number> = {}
    for (let index = 0; index < MAX_CUSTOM_FIELD_KEYS_PER_RECORD + 1; index++) {
      values[`field_${index}`] = index
    }

    const defs = Object.keys(values).map((key) => ({ key, kind: 'integer', configJson: {} }))
    const result = validateValuesAgainstDefs(values, defs as any)

    expect(result.ok).toBe(false)
    expect(result.fieldErrors._customFields).toBe(TOO_MANY_CUSTOM_FIELDS_ERROR)
  })

  it('fails closed before testing oversized regex patterns', () => {
    const defs = [
      {
        key: 'code',
        kind: 'text',
        configJson: {
          validation: [
            {
              rule: 'regex',
              param: `^${'a'.repeat(MAX_CUSTOM_FIELD_REGEX_PATTERN_LENGTH)}$`,
              message: 'pattern too large',
            },
          ],
        },
      },
    ]

    const result = validateValuesAgainstDefs({ code: 'a' }, defs as any)

    expect(result.ok).toBe(false)
    expect(result.fieldErrors['cf_code']).toBe('pattern too large')
  })
})
