/** @jest-environment jsdom */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { SalesDocumentAdjustmentsSection } from '../AdjustmentsSection'
import type { AdjustmentSubmitPayload } from '../AdjustmentDialog'

const mockRunDocumentMutation = jest.fn(async (
  operation: () => Promise<unknown>,
  _payload?: Record<string, unknown>,
  options?: { onSuccess?: () => Promise<void> | void },
) => {
  const result = await operation()
  await options?.onSuccess?.()
  return result
})
const mockCreateCrud = jest.fn(async () => ({ ok: true }))
const mockUpdateCrud = jest.fn(async () => ({ ok: true }))
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key
let submitAdjustment: ((values: AdjustmentSubmitPayload) => Promise<void>) | null = null
let submitAdjustmentSuccess: (() => Promise<void> | void) | null = null
let capturedDialogDocumentId: string | null | undefined

jest.mock('../useSalesDocumentMutation', () => ({
  useSalesDocumentMutation: (kind: string, documentId: string) => {
    expect(kind).toBe('quote')
    expect(documentId).toBe('quote-id')
    return mockRunDocumentMutation
  },
}))
jest.mock('../AdjustmentDialog', () => ({
  AdjustmentDialog: ({
    documentId,
    onSubmit,
    onSubmitSuccess,
  }: {
    documentId?: string | null
    onSubmit: (values: AdjustmentSubmitPayload) => Promise<void>
    onSubmitSuccess?: () => Promise<void> | void
  }) => {
    capturedDialogDocumentId = documentId
    submitAdjustment = onSubmit
    submitAdjustmentSuccess = onSubmitSuccess ?? null
    return null
  },
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'en',
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'organization-id', tenantId: 'tenant-id' }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async () => ({ ok: true, result: { items: [] } }),
  withScopedApiRequestHeaders: async (_headers: unknown, operation: () => Promise<unknown>) => operation(),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  updateCrud: (...args: unknown[]) => mockUpdateCrud(...args),
  deleteCrud: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('../optimisticLock', () => ({
  handleSectionMutationError: () => false,
  salesDocumentMutationVersion: ({ updatedAt }: { updatedAt?: string | null }) => updatedAt,
}))

describe('quote adjustment aggregate session', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    submitAdjustment = null
    submitAdjustmentSuccess = null
    capturedDialogDocumentId = undefined
  })

  it.each([undefined, 'adjustment-id'])('binds AdjustmentDialog to the canonical quote documentId and performs create/update without nesting a second guard (%s)', async (id) => {
    const onDocumentChanged = jest.fn().mockResolvedValue(undefined)
    render(
      <SalesDocumentAdjustmentsSection
        documentId="quote-id"
        kind="quote"
        currencyCode="USD"
        onDocumentChanged={onDocumentChanged}
      />,
    )
    await waitFor(() => expect(submitAdjustment).not.toBeNull())
    expect(capturedDialogDocumentId).toBe('quote-id')
    await act(async () => {
      await submitAdjustment?.({ id, kind: 'shipping', label: 'Shipping', amountNet: 15, amountGross: 18.45 })
    })
    expect(mockRunDocumentMutation).not.toHaveBeenCalled()
    const action = id ? mockUpdateCrud : mockCreateCrud
    expect(action).toHaveBeenCalledWith('sales/quote-adjustments', expect.objectContaining({
      quoteId: 'quote-id', ...(id ? { id } : {}),
    }), expect.any(Object))
    await act(async () => {
      await submitAdjustmentSuccess?.()
    })
    expect(onDocumentChanged).toHaveBeenCalledTimes(1)
  })
})
