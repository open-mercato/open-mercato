/**
 * @jest-environment jsdom
 */

type CapturedProps = {
  initialValues?: Record<string, unknown>
  fields?: Array<{ id: string; readOnly?: boolean }>
  onSubmit: (values: Record<string, unknown>) => Promise<void>
}

let captured: CapturedProps | null = null

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedProps) => {
    captured = props
    return null
  },
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('../hooks/useCurrencyDictionary', () => ({
  useCurrencyDictionary: () => ({ data: { entries: [] }, isLoading: false, refetch: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: { items: [] } })),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
}))

import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DealForm } from '../DealForm'

it.each([
  { valueMode: 'line_items', readOnly: true, amounts: [] },
  { valueMode: 'manual', readOnly: undefined, amounts: ['valueAmount', 'valueAmountExact'] },
])('submits the amount of a $valueMode deal only when it can be edited', async ({ valueMode, readOnly, amounts }) => {
  const onSubmit = jest.fn(async (_payload: { base: Record<string, unknown> }) => {})
  renderWithProviders(<DealForm
    mode="edit"
    initialValues={{ id: 'deal-1', title: 'Renewal', valueMode, valueAmountExact: '225.2777', valueAmount: 225.2777, valueCurrency: 'EUR' }}
    onSubmit={onSubmit}
  />)
  expect(captured?.fields?.find(({ id }) => id === 'valueAmount')?.readOnly).toBe(readOnly)
  await captured!.onSubmit({ ...captured!.initialValues, title: 'Renewal 2027' })
  const { base } = onSubmit.mock.calls[0][0]
  expect(base).toMatchObject({ title: 'Renewal 2027', valueCurrency: 'EUR' })
  expect(Object.keys(base).filter((key) => key.startsWith('valueAmount')).sort()).toEqual(amounts)
})
