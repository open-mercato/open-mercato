/** @jest-environment node */

import {
  errorHandlerInitiator,
  isUnattendedWorkflowInitiator,
  normalizeWorkflowUserId,
  processInitiator,
  resolveErrorHandlerInitiatedBy,
} from '../unattended-initiator'

describe('unattended workflow initiators', () => {
  test.each([
    'trigger:on-person',
    '  trigger:on-person  ',
    'error-handler:inst-1',
    'process:exec-1',
  ])('treats %s as unattended', (value) => {
    expect(isUnattendedWorkflowInitiator(value)).toBe(true)
    expect(normalizeWorkflowUserId(value)).toBeNull()
  })

  test.each([undefined, null, '', '  ', 'user-1', 'api_key:test-key'])(
    'does not treat %p as an unattended marker',
    (value) => {
      expect(isUnattendedWorkflowInitiator(value)).toBe(false)
    },
  )

  test('normalizeWorkflowUserId keeps a real user id', () => {
    expect(normalizeWorkflowUserId('  user-1  ')).toBe('user-1')
  })

  test('error handler inherits a parent initiator and otherwise stamps a marker', () => {
    expect(resolveErrorHandlerInitiatedBy('user-1', 'failed-1')).toBe('user-1')
    expect(resolveErrorHandlerInitiatedBy('trigger:on-person', 'failed-1')).toBe('trigger:on-person')
    expect(resolveErrorHandlerInitiatedBy(null, 'failed-1')).toBe(errorHandlerInitiator('failed-1'))
    expect(resolveErrorHandlerInitiatedBy('  ', 'failed-1')).toBe('error-handler:failed-1')
  })

  test('process initiator uses the execution id', () => {
    expect(processInitiator('exec-1')).toBe('process:exec-1')
  })
})
