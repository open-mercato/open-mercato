import en from '../../../i18n/en.json'
import { describeConditionExpression } from '../conditionSummary'
import type { GroupCondition } from '../conditionValidation'

const dict = en as Record<string, string>

function translate(key: string, params?: Record<string, unknown>): string {
  const template = dict[key] ?? key
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => String(params?.[name] ?? ''))
}

describe('describeConditionExpression', () => {
  it('returns null for an empty tree', () => {
    expect(describeConditionExpression(null, translate)).toBeNull()
    expect(describeConditionExpression({ operator: 'AND', rules: [] }, translate)).toBeNull()
  })

  it('reads a flat AND group as one sentence', () => {
    const group: GroupCondition = {
      operator: 'AND',
      rules: [
        { field: 'status', operator: '=', value: 'ACTIVE' },
        { field: 'total', operator: '>=', value: 100 },
      ],
    }
    expect(describeConditionExpression(group, translate)).toBe('Status is "ACTIVE" and total is at least 100')
  })

  it('wraps nested alternatives in parentheses and joins list values', () => {
    const group: GroupCondition = {
      operator: 'AND',
      rules: [
        { field: 'customer.tier', operator: 'IN', value: ['gold', 'vip', 'partner'] },
        {
          operator: 'OR',
          rules: [
            { field: 'total', operator: '>', value: 1000 },
            { field: 'notes', operator: 'IS_NOT_EMPTY' },
          ],
        },
      ],
    }
    expect(describeConditionExpression(group, translate)).toBe(
      'Customer.tier is any of "gold", "vip" or "partner" and (total is greater than 1000 or notes is not empty)',
    )
  })

  it('describes field comparisons, negated groups and unfinished rows', () => {
    const group: GroupCondition = {
      operator: 'NOT',
      rules: [
        { field: 'shippedAt', operator: '>', valueField: 'promisedAt' },
        { field: '', operator: '=', value: null },
      ],
    }
    expect(describeConditionExpression(group, translate)).toBe(
      'Not (shippedAt is greater than the value of promisedAt and … is …)',
    )
  })

  it('handles malformed or null child entries gracefully without throwing', () => {
    const malformed = {
      operator: 'AND',
      rules: [null, { field: 123, operator: '=' }],
    } as unknown as GroupCondition
    expect(describeConditionExpression(malformed, translate)).toBe('… and … is …')
  })
})
