import { describe, expect, test } from '@jest/globals'
import { extractLogEventType, serializeLogRule } from '../execution-log'

describe('execution-log helpers', () => {
  test('extractLogEventType reads trimmed string eventType from object inputContext', () => {
    expect(extractLogEventType({ eventType: 'updated' })).toBe('updated')
    expect(extractLogEventType({ eventType: '  created  ' })).toBe('created')
    expect(extractLogEventType({ eventType: '   ' })).toBeNull()
    expect(extractLogEventType({ eventType: 123 })).toBeNull()
    expect(extractLogEventType(['updated'])).toBeNull()
    expect(extractLogEventType(null)).toBeNull()
    expect(extractLogEventType(undefined)).toBeNull()
    expect(extractLogEventType('updated')).toBeNull()
  })

  test('serializeLogRule returns rule summary when id is present and null otherwise', () => {
    expect(serializeLogRule({
      id: '323e4567-e89b-12d3-a456-426614174001',
      ruleId: 'RULE-001',
      ruleName: 'My Rule',
      ruleType: 'ACTION',
      entityType: 'WorkOrder',
    })).toEqual({
      id: '323e4567-e89b-12d3-a456-426614174001',
      ruleId: 'RULE-001',
      ruleName: 'My Rule',
      ruleType: 'ACTION',
      entityType: 'WorkOrder',
    })
    expect(serializeLogRule(null)).toBeNull()
    expect(serializeLogRule(undefined)).toBeNull()
    expect(serializeLogRule({ id: '' })).toBeNull()
  })
})
