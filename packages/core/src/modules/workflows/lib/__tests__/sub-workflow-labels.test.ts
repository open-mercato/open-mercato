import { describe, test, expect } from '@jest/globals'
import {
  RESERVED_SUB_WORKFLOW_PARENT_LABELS,
  hasAnySubWorkflowParentLabel,
  isSubWorkflowUuid,
  readSubWorkflowParentLinkage,
  stripReservedSubWorkflowLabels,
} from '../sub-workflow-labels'

const VALID_UUID_A = '00000000-0000-4000-8000-000000000001'
const VALID_UUID_B = '00000000-0000-4000-8000-000000000002'

describe('sub-workflow-labels (#13906)', () => {
  test('strips all reserved parent linkage labels while preserving unrelated user labels', () => {
    const cleaned = stripReservedSubWorkflowLabels({
      parentInstanceId: VALID_UUID_A,
      parentStepId: 'approval',
      parentStepInstanceId: VALID_UUID_B,
      env: 'staging',
      team: 'finance',
    })

    expect(cleaned).toEqual({ env: 'staging', team: 'finance' })
    for (const reserved of RESERVED_SUB_WORKFLOW_PARENT_LABELS) {
      expect(cleaned).not.toHaveProperty(reserved)
    }
  })

  test('returns undefined when only reserved parent labels or empty input are provided', () => {
    expect(stripReservedSubWorkflowLabels(undefined)).toBeUndefined()
    expect(stripReservedSubWorkflowLabels(null)).toBeUndefined()
    expect(stripReservedSubWorkflowLabels({})).toBeUndefined()
    expect(
      stripReservedSubWorkflowLabels({
        parentInstanceId: VALID_UUID_A,
        parentStepId: 'approval',
        parentStepInstanceId: VALID_UUID_B,
      }),
    ).toBeUndefined()
  })

  test('readSubWorkflowParentLinkage accepts valid UUID parent linkage and rejects missing or malformed fields', () => {
    expect(
      readSubWorkflowParentLinkage({
        parentInstanceId: VALID_UUID_A,
        parentStepId: 'approval',
        parentStepInstanceId: VALID_UUID_B,
      }),
    ).toEqual({
      parentInstanceId: VALID_UUID_A,
      parentStepId: 'approval',
      parentStepInstanceId: VALID_UUID_B,
    })

    expect(readSubWorkflowParentLinkage(undefined)).toBeNull()
    expect(readSubWorkflowParentLinkage({ parentInstanceId: 'not-a-uuid', parentStepId: 'approval', parentStepInstanceId: VALID_UUID_B })).toBeNull()
    expect(readSubWorkflowParentLinkage({ parentInstanceId: VALID_UUID_A, parentStepId: '   ', parentStepInstanceId: VALID_UUID_B })).toBeNull()
    expect(readSubWorkflowParentLinkage({ parentInstanceId: VALID_UUID_A, parentStepId: 'approval', parentStepInstanceId: 'not-a-uuid' })).toBeNull()
  })

  test('hasAnySubWorkflowParentLabel and isSubWorkflowUuid detect reserved keys and UUID format', () => {
    expect(hasAnySubWorkflowParentLabel({ parentInstanceId: 'x' })).toBe(true)
    expect(hasAnySubWorkflowParentLabel({ custom: 'y' })).toBe(false)
    expect(hasAnySubWorkflowParentLabel(undefined)).toBe(false)

    expect(isSubWorkflowUuid(VALID_UUID_A)).toBe(true)
    expect(isSubWorkflowUuid('not-a-uuid')).toBe(false)
    expect(isSubWorkflowUuid(null)).toBe(false)
  })

  test('handles malformed non-object/array JSONB labels and inherited prototype properties safely', () => {
    expect(stripReservedSubWorkflowLabels(['parentInstanceId'] as unknown as Record<string, string>)).toBeUndefined()
    expect(readSubWorkflowParentLinkage(['a', 'b'] as unknown as Record<string, string>)).toBeNull()
    expect(hasAnySubWorkflowParentLabel('parentInstanceId' as unknown as Record<string, string>)).toBe(false)

    const inherited = Object.create({
      parentInstanceId: VALID_UUID_A,
      parentStepId: 'approval',
      parentStepInstanceId: VALID_UUID_B,
    }) as Record<string, string>
    expect(readSubWorkflowParentLinkage(inherited)).toBeNull()
    expect(hasAnySubWorkflowParentLabel(inherited)).toBe(false)
  })
})
