/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { AddDomainBindingDialog } from '../AddDomainBindingDialog'

const mockTriggerEvent = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate }
})

it('vetoes creating a binding and retries the same action through the mutation context', async () => {
  const onCreated = jest.fn(async () => undefined)
  const onOpenChange = jest.fn()
  const tenant = { id: '47287b13-d7b3-4f69-bfbe-fb1d586c9564', name: 'Example tenant' }
  const payload = { hostname: 'legal.example.com', tenantId: tenant.id }
  const contexts: Array<{ retryLastMutation: () => Promise<boolean> }> = []
  mockTriggerEvent
    .mockImplementationOnce(async (_event, _payload, context: (typeof contexts)[number]) => {
      contexts.push(context)
      return { ok: false, message: 'Guard veto' }
    })
    .mockResolvedValue({ ok: true })
  jest.mocked(apiCall).mockResolvedValue({
    ok: true,
    status: 201,
    result: { id: 'binding-id' },
    response: {} as Response,
    cacheStatus: null,
  })

  render(<AddDomainBindingDialog open tenants={[tenant]} onOpenChange={onOpenChange} onCreated={onCreated} />)
  fireEvent.change(screen.getByLabelText('Hostname'), { target: { value: payload.hostname } })
  fireEvent.change(screen.getByLabelText('Tenant'), { target: { value: payload.tenantId } })
  fireEvent.click(screen.getByRole('button', { name: 'Add hostname binding' }))

  await waitFor(() => expect(flash).toHaveBeenCalledWith('Guard veto', 'error'))
  expect(apiCall).not.toHaveBeenCalled()
  expect(onCreated).not.toHaveBeenCalled()

  await act(async () => {
    await expect(contexts[0].retryLastMutation()).resolves.toBe(true)
  })

  expect(apiCall).toHaveBeenCalledTimes(1)
  expect(apiCall).toHaveBeenCalledWith('/api/content/legal-document-domains', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify(payload),
  }))
  expect(mockTriggerEvent.mock.calls.map(([event]) => event)).toEqual([
    'onBeforeSave', 'onBeforeSave', 'onAfterSave',
  ])
  expect(onOpenChange).toHaveBeenCalledWith(false)
  expect(onCreated).toHaveBeenCalledTimes(1)
})
