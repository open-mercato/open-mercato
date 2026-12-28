import { createContainer } from 'awilix'
import { getProcessDiRegistrar, isProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { register } from '../di'

describe('calendar_sync DI registration', () => {
  it('is marked as process-safe and registers entities and scoped privacy handler without resolving em', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    const resolve = jest.spyOn(root, 'resolve')
    getProcessDiRegistrar(register)!(root)

    expect(resolve).not.toHaveBeenCalled()
    expect(root.hasRegistration('calendarSyncPrivacyHandler')).toBe(true)
    expect(root.hasRegistration('CalendarConnection')).toBe(true)
    expect(root.hasRegistration('CalendarSyncSettings')).toBe(true)
  })
})
