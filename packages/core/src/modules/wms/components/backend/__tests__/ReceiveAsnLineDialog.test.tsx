/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { dismissRecordConflict, getRecordConflictForTest, showRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { asnReceiveLineSchema } from '../../../data/validators'
import { ReceiveAsnLineDialog } from '../ReceiveAsnLineDialog'

const mockApiCall = jest.fn()
const mockRunMutation = jest.fn()
const mockInvalidateQueries = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, values?: Record<string, number>) =>
    (fallback ?? key).replace(/\{(\w+)\}/g, (match, name: string) => String(values?.[name] ?? match)),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => mockRunMutation(...args),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
}))

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}))

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
    disabled,
  }: {
    placeholder: string
    value: string
    onChange: (v: string) => void
    disabled?: boolean
  }) => (
    <input
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      data-testid={`combobox-${placeholder}`}
    />
  ),
}))

const mockHasStagingLocations = jest.fn()

jest.mock('../inventoryMutationLoaders', () => ({
  hasStagingLocations: (...args: unknown[]) => mockHasStagingLocations(...args),
  loadStagingLocationOptions: jest.fn(async () => [{ value: 'loc-1', label: 'STG-1' }]),
  resolveLocationLabel: jest.fn(async () => 'STG-1'),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

const access = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canReceive: true,
} as any

function lineReload(receivedQty: number | string) {
  return {
    ok: true,
    status: 200,
    result: { items: [{ received_qty: receivedQty }] },
    response: new Response(null, { status: 200 }),
  }
}

function receiveOk(
  receivedQty: number,
  movementIds?: string[],
  appliedQty = receivedQty - 2,
  attemptReplayed = false,
) {
  return {
    ok: true,
    status: 200,
    result: {
      ok: true,
      receivedQty,
      movementIds,
      appliedQty,
      attemptReplayed,
      asnUpdatedAt: '2026-08-22T10:05:00.000Z',
    },
    response: new Response(null, { status: 200 }),
  }
}

function conflict(currentUpdatedAt: string) {
  return {
    ok: false,
    status: 409,
    result: {
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      expectedUpdatedAt: line.asnUpdatedAt,
      currentUpdatedAt,
    },
    response: new Response(null, { status: 409 }),
  }
}

const line = {
  lineId: 'line-1',
  catalogVariantId: 'var-1',
  expectedQty: 10,
  receivedQty: 2,
  variantLabel: 'SKU-1',
  targetStagingLocationId: '33333333-3333-4333-8333-333333333333',
  asnUpdatedAt: '2026-08-22T10:00:00.000Z',
}

describe('ReceiveAsnLineDialog', () => {
  beforeEach(() => {
    dismissRecordConflict()
    jest.clearAllMocks()
    mockApiCall.mockReset()
    mockRunMutation.mockReset()
    mockHasStagingLocations.mockResolvedValue(true)
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) =>
      operation(),
    )
  })

  it('explains how to fix an empty staging list when the warehouse has no Dock or Staging location', async () => {
    mockHasStagingLocations.mockResolvedValue(false)

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{ ...line, targetStagingLocationId: null }}
      />,
    )

    const hint = await screen.findByTestId('wms-staging-location-missing-hint')
    expect(hint.textContent).toContain('This warehouse has no Dock or Staging location.')
    expect(hint.querySelector('a')?.getAttribute('href')).toBe('/backend/wms/locations')
    expect(mockHasStagingLocations).toHaveBeenCalledWith('22222222-2222-2222-2222-222222222222')

    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    expect(await screen.findByText('wms.backend.asns.receive.errors.stagingRequired')).toBeTruthy()
    expect(screen.getByTestId('wms-staging-location-missing-hint')).toBeTruthy()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('does not show the missing-location hint when the warehouse has a Dock or Staging location', async () => {
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    await waitFor(() => expect(mockHasStagingLocations).toHaveBeenCalled())
    await Promise.resolve()
    expect(screen.queryByTestId('wms-staging-location-missing-hint')).toBeNull()
  })

  it('does not show the missing-location hint when the availability check fails', async () => {
    mockHasStagingLocations.mockRejectedValue(new Error('[internal] network'))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    await waitFor(() => expect(mockHasStagingLocations).toHaveBeenCalled())
    await Promise.resolve()
    expect(screen.queryByTestId('wms-staging-location-missing-hint')).toBeNull()
  })

  it('derives fractional remaining and target quantities accepted by the receipt schema', async () => {
    mockApiCall.mockResolvedValueOnce(receiveOk(0.3, ['movement-1'], 0.2))
    const asnId = '11111111-1111-4111-8111-111111111111'
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={{
          ...access,
          organizationId: '44444444-4444-4444-8444-444444444444',
          tenantId: '55555555-5555-4555-8555-555555555555',
          userId: '66666666-6666-4666-8666-666666666666',
        }}
        asnId={asnId}
        warehouseId="22222222-2222-4222-8222-222222222222"
        line={{ ...line, lineId: '77777777-7777-4777-8777-777777777777', expectedQty: 0.3, receivedQty: 0.1 }}
      />,
    )
    expect(screen.getByTestId('receive-asn-qty')).toHaveValue(0.2)
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    const body = JSON.parse(mockApiCall.mock.calls[0][1].body)
    expect(asnReceiveLineSchema.parse({ ...body, asnId })).toMatchObject({ receivedQty: 0.2, targetReceivedQty: 0.3 })
  })

  it('disables receipt fields while the submit request is pending', async () => {
    mockApiCall.mockImplementation(() => new Promise(() => undefined))
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    expect(screen.getByTestId('receive-asn-qty')).not.toBeDisabled()
    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    await waitFor(() => expect(screen.getByTestId('receive-asn-qty')).toBeDisabled())
    expect(screen.getByTestId('receive-asn-qc')).toBeDisabled()
    expect(screen.getByTestId('receive-asn-serials')).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Lot number' })).toBeDisabled()
    expect(screen.getByTestId('combobox-Select staging or dock')).toBeDisabled()
  })

  it('associates the QC outcome label with the select trigger', () => {
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    const qc = screen.getByRole('combobox', { name: 'QC outcome' })
    expect(qc).toBe(screen.getByTestId('receive-asn-qc'))
    expect(qc).toHaveAttribute('aria-required', 'true')
    expect(screen.getByText('QC outcome').closest('label')).toHaveAttribute('for', qc.id)
  })

  it('renders the ASN receive dialog distinctly from ad-hoc receive', () => {
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    expect(screen.getByText('Receive ASN line')).toBeTruthy()
    expect(screen.getByText('SKU-1')).toBeTruthy()
    expect(screen.getByTestId('receive-asn-submit')).toBeTruthy()
    expect(screen.queryByText('Receive inventory (no ASN)')).toBeNull()
  })

  it('shows a translatable error instead of the raw zod message when the received quantity is not positive', async () => {
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    const quantityInput = screen.getByTestId('receive-asn-qty')
    fireEvent.change(quantityInput, { target: { value: '0' } })
    fireEvent.submit(quantityInput.closest('form') as HTMLFormElement)

    expect(await screen.findByText('wms.backend.asns.receive.errors.quantityPositive')).toBeTruthy()
    expect(screen.queryByText(/Too small/)).toBeNull()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('refreshes the optimistic-lock token from a 409 so retry sends a fresh If-Match', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    mockApiCall
      .mockResolvedValueOnce(conflict(freshUpdatedAt))
      .mockResolvedValueOnce(lineReload(2))
      .mockResolvedValueOnce(receiveOk(10))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(line.asnUpdatedAt)
    expect(String(mockApiCall.mock.calls[1][0])).toContain('/api/wms/receiving-lines?ids=line-1')

    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
    expect(mockApiCall.mock.calls[2][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
    await waitFor(() => expect(getRecordConflictForTest()).toBeNull())
  })

  it('removes its own conflict when leaving an unresolved receipt', async () => {
    mockApiCall
      .mockResolvedValueOnce(conflict('2026-08-22T10:05:00.000Z'))
      .mockResolvedValueOnce(lineReload(3))
    const { unmount } = render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await screen.findByText(/Received: 3/)
    expect(getRecordConflictForTest()?.onRefresh).toEqual(expect.any(Function))
    unmount()
    expect(getRecordConflictForTest()).toBeNull()
  })

  it('preserves a newer conflict belonging to another operation on retry', async () => {
    mockApiCall
      .mockResolvedValueOnce(conflict('2026-08-22T10:05:00.000Z'))
      .mockResolvedValueOnce(lineReload(3))
      .mockResolvedValueOnce(receiveOk(10))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await screen.findByText(/Received: 3/)
    expect(getRecordConflictForTest()?.onRefresh).toEqual(expect.any(Function))
    act(() => showRecordConflict({ message: 'Another operation', onRefresh: jest.fn() }))
    const newer = getRecordConflictForTest()
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByTestId('receive-asn-submit')).not.toBeDisabled())
    expect(getRecordConflictForTest()).toBe(newer)
    act(() => dismissRecordConflict())
  })

  it('retryLastMutation reuses the closed operation with a fresh If-Match from the lock ref', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    let capturedOperation: (() => Promise<unknown>) | null = null
    mockRunMutation.mockImplementation(async ({ operation }: { operation: () => Promise<unknown> }) => {
      capturedOperation = operation
      return operation()
    })
    mockApiCall
      .mockResolvedValueOnce(conflict(freshUpdatedAt))
      .mockResolvedValueOnce(lineReload(2))
      .mockResolvedValueOnce(receiveOk(10))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))
    expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(line.asnUpdatedAt)

    // Simulate injection retry: same closed operation, no re-render required.
    await capturedOperation!()
    expect(mockApiCall).toHaveBeenCalledTimes(3)
    expect(mockApiCall.mock.calls[2][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
  })

  it.each(['passed', 'failed'] as const)(
    'replays one %s receipt after a lost response, a stale 409, and a reload',
    async (qcStatus) => {
      const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
      const onOpenChange = jest.fn()
      mockApiCall
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(conflict(freshUpdatedAt))
        .mockResolvedValueOnce(lineReload(5))
        .mockResolvedValueOnce(receiveOk(5, [], 0, true))

      render(
        <ReceiveAsnLineDialog
          open
          onOpenChange={onOpenChange}
          access={access}
          asnId="11111111-1111-1111-1111-111111111111"
          warehouseId="22222222-2222-2222-2222-222222222222"
          line={{
            ...line,
            expectedQty: 5,
            receivedQty: 2,
            qcStatus,
            rejectionReason: qcStatus === 'failed' ? 'Damaged carton' : null,
          }}
        />,
      )

      fireEvent.change(screen.getByTestId('receive-asn-qty'), { target: { value: '3' } })
      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.getByTestId('receive-asn-submit')).not.toBeDisabled())

      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
      expect(screen.getByText(/Received: 5/)).toBeTruthy()

      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(4))

      const bodies = [0, 1, 3].map((index) => JSON.parse(String(mockApiCall.mock.calls[index][1].body)) as {
        targetReceivedQty?: number
        idempotencyKey?: string
        qcStatus?: string
      })
      expect(bodies.map((body) => body.targetReceivedQty)).toEqual([5, 5, 5])
      expect(bodies[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
      expect(bodies[1]?.idempotencyKey).toBe(bodies[0]?.idempotencyKey)
      expect(bodies[2]?.idempotencyKey).toBe(bodies[0]?.idempotencyKey)
      expect(bodies[2]?.qcStatus).toBe(qcStatus)
      expect(mockApiCall.mock.calls[0][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(line.asnUpdatedAt)
      expect(mockApiCall.mock.calls[1][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(line.asnUpdatedAt)
      expect(mockApiCall.mock.calls[3][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(freshUpdatedAt)
      await waitFor(() =>
        expect(flash).toHaveBeenCalledWith(
          qcStatus === 'failed' ? 'ASN line recorded with QC fail' : 'ASN line received',
          'success',
        ),
      )
      expect(onOpenChange).toHaveBeenCalledWith(false)
    },
  )

  it.each(['passed', 'failed'] as const)(
    'keeps a %s batch open when another operator reached the target',
    async (qcStatus) => {
      const onOpenChange = jest.fn()
      mockApiCall
        .mockResolvedValueOnce(conflict('2026-08-22T10:05:00.000Z'))
        .mockResolvedValueOnce(lineReload(5))
        .mockResolvedValueOnce(receiveOk(5, [], 0))

      render(
        <ReceiveAsnLineDialog
          open
          onOpenChange={onOpenChange}
          access={access}
          asnId="11111111-1111-1111-1111-111111111111"
          warehouseId="22222222-2222-2222-2222-222222222222"
          line={{ ...line, expectedQty: 5, qcStatus, rejectionReason: 'Damaged carton' }}
        />,
      )

      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await screen.findByText(/Received: 5/)
      await waitFor(() => expect(screen.getByTestId('receive-asn-submit')).not.toBeDisabled())
      fireEvent.click(screen.getByTestId('receive-asn-submit'))

      await waitFor(() => expect(flash).toHaveBeenCalledWith(expect.stringContaining('Nothing new was recorded'), 'warning'))
      const first = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as { idempotencyKey: string }
      expect(JSON.parse(String(mockApiCall.mock.calls[2][1].body))).toMatchObject({
        idempotencyKey: first.idempotencyKey,
        targetReceivedQty: 5,
        qcStatus,
      })
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(flash).not.toHaveBeenCalledWith(expect.any(String), 'success')
    },
  )

  it.each(['passed', 'failed'] as const)(
    'reports a partially applied %s retry and offers only the unrecorded amount',
    async (qcStatus) => {
      const onOpenChange = jest.fn()
      const onSuccess = jest.fn()
      mockApiCall
        .mockResolvedValueOnce(conflict('2026-08-22T10:04:00.000Z'))
        .mockResolvedValueOnce(lineReload(3))
        .mockResolvedValueOnce(receiveOk(5, qcStatus === 'passed' ? ['mov-1'] : [], 2))
        .mockResolvedValueOnce(receiveOk(6, qcStatus === 'passed' ? ['mov-2'] : [], 1))

      render(
        <ReceiveAsnLineDialog
          open
          onOpenChange={onOpenChange}
          onSuccess={onSuccess}
          access={access}
          asnId="11111111-1111-1111-1111-111111111111"
          warehouseId="22222222-2222-2222-2222-222222222222"
          line={{ ...line, receivedQty: 2, expectedQty: 5, qcStatus, rejectionReason: 'Damaged carton' }}
        />,
      )

      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await screen.findByText(/Received: 3/)
      expect(getRecordConflictForTest()?.currentUpdatedAt).toBe('2026-08-22T10:04:00.000Z')
      await waitFor(() => expect(screen.getByTestId('receive-asn-submit')).not.toBeDisabled())
      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await waitFor(() => expect(flash).toHaveBeenCalledWith(
        'Recorded 2 of 3. Check the remaining 1 before submitting again.',
        'warning',
      ))
      expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'success')
      expect(screen.getByTestId('receive-asn-qty')).toHaveValue(1)
      expect(getRecordConflictForTest()).toBeNull()
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(onSuccess).not.toHaveBeenCalled()
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['wms-putaway-queue'] })
      const first = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as { idempotencyKey: string }
      expect(JSON.parse(String(mockApiCall.mock.calls[2][1].body))).toMatchObject({
        idempotencyKey: first.idempotencyKey,
        receivedQty: 3,
        targetReceivedQty: 5,
      })

      fireEvent.click(screen.getByTestId('receive-asn-submit'))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      expect(JSON.parse(String(mockApiCall.mock.calls[3][1].body))).toMatchObject({
        idempotencyKey: expect.not.stringMatching(first.idempotencyKey),
        receivedQty: 1,
        targetReceivedQty: 6,
        qcStatus,
      })
      expect(mockApiCall.mock.calls[3][1].headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe('2026-08-22T10:05:00.000Z')
      expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ receivedQty: 6 }))
    },
  )

  it('starts a new batch when the quantity changes after a conflict', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    mockApiCall
      .mockResolvedValueOnce(conflict(freshUpdatedAt))
      .mockResolvedValueOnce(lineReload(5))
      .mockResolvedValueOnce(receiveOk(6, ['mov-2'], 1))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{ ...line, expectedQty: 8, receivedQty: 2 }}
      />,
    )

    fireEvent.change(screen.getByTestId('receive-asn-qty'), { target: { value: '3' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))

    fireEvent.change(screen.getByTestId('receive-asn-qty'), { target: { value: '1' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))

    const first = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as {
      targetReceivedQty?: number
      idempotencyKey?: string
    }
    const next = JSON.parse(String(mockApiCall.mock.calls[2][1].body)) as {
      targetReceivedQty?: number
      idempotencyKey?: string
    }
    expect(first.targetReceivedQty).toBe(5)
    expect(next.targetReceivedQty).toBe(6)
    expect(next.idempotencyKey).not.toBe(first.idempotencyKey)
  })

  it('warns instead of reporting success when a retry after a failed reload is a stale no-op', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    const onOpenChange = jest.fn()
    mockApiCall
      .mockResolvedValueOnce(conflict(freshUpdatedAt))
      .mockResolvedValueOnce({ ok: false, status: 500, result: null, response: new Response(null, { status: 500 }) })
      .mockResolvedValueOnce(receiveOk(5, [], 0))
      .mockResolvedValueOnce(receiveOk(8, ['mov-1'], 3))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={onOpenChange}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={line}
      />,
    )

    fireEvent.change(screen.getByTestId('receive-asn-qty'), { target: { value: '3' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
    const staleBody = JSON.parse(String(mockApiCall.mock.calls[2][1].body)) as { targetReceivedQty?: number }
    expect(staleBody.targetReceivedQty).toBe(5)
    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith(expect.stringContaining('Nothing new was recorded'), 'warning'),
    )
    expect(flash).not.toHaveBeenCalledWith('ASN line received', 'success')
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(4))
    const retryBody = JSON.parse(String(mockApiCall.mock.calls[3][1].body)) as { targetReceivedQty?: number }
    expect(retryBody.targetReceivedQty).toBe(8)
    await waitFor(() => expect(flash).toHaveBeenCalledWith('ASN line received', 'success'))
  })

  it('treats an applied QC-failed retry as recorded when the line reload failed', async () => {
    const freshUpdatedAt = '2026-08-22T10:05:00.000Z'
    const onOpenChange = jest.fn()
    mockApiCall
      .mockResolvedValueOnce(conflict(freshUpdatedAt))
      .mockResolvedValueOnce({ ok: false, status: 500, result: null, response: new Response(null, { status: 500 }) })
      .mockResolvedValueOnce(receiveOk(5, [], 3))

    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={onOpenChange}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{
          ...line,
          expectedQty: 5,
          receivedQty: 2,
          qcStatus: 'failed',
          rejectionReason: 'Damaged carton',
        }}
      />,
    )

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(3))
    const retryBody = JSON.parse(String(mockApiCall.mock.calls[2][1].body)) as {
      targetReceivedQty?: number
      qcStatus?: string
    }
    expect(retryBody.targetReceivedQty).toBe(5)
    expect(retryBody.qcStatus).toBe('failed')
    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith('ASN line recorded with QC fail', 'success'),
    )
    expect(flash).not.toHaveBeenCalledWith(expect.stringContaining('Nothing new was recorded'), 'warning')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('forwards trimmed serials stored on the line', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: true, receivedQty: 2 },
      response: new Response(null, { status: 200 }),
    })
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{
          ...line,
          expectedQty: 2,
          receivedQty: 0,
          serialNumbers: [' S1 ', 'S2'],
        }}
      />,
    )

    const serials = screen.getByTestId('receive-asn-serials') as HTMLTextAreaElement
    expect(serials.value).toBe('S1\nS2')
    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    const body = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as { serialNumbers?: string[] }
    expect(body.serialNumbers).toEqual(['S1', 'S2'])
  })

  it('submits only the new batch after a partial serial receipt', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: true, receivedQty: 4 },
      response: new Response(null, { status: 200 }),
    })
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{
          ...line,
          expectedQty: 4,
          receivedQty: 2,
          serialNumbers: ['S1', 'S2'],
        }}
      />,
    )

    const serials = screen.getByTestId('receive-asn-serials') as HTMLTextAreaElement
    expect(serials.value).toBe('')
    expect(screen.getByTestId('receive-asn-known-serials').textContent).toContain('S1, S2')
    expect((screen.getByTestId('receive-asn-qty') as HTMLInputElement).value).toBe('2')

    fireEvent.change(serials, { target: { value: 'S1\nS3' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    expect(await screen.findByText('Duplicate serial numbers are not allowed.')).toBeTruthy()
    expect(mockApiCall).not.toHaveBeenCalled()

    fireEvent.change(serials, { target: { value: 'S3\nS4' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    const body = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as {
      serialNumbers?: string[]
      receivedQty?: number
      targetReceivedQty?: number
    }
    expect(body.serialNumbers).toEqual(['S3', 'S4'])
    expect(body.receivedQty).toBe(2)
    expect(body.targetReceivedQty).toBe(4)
  })

  it('rejects duplicate serials without submitting', async () => {
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{ ...line, expectedQty: 2, receivedQty: 0 }}
      />,
    )

    fireEvent.change(screen.getByTestId('receive-asn-serials'), { target: { value: 'S1\nS1' } })
    fireEvent.click(screen.getByTestId('receive-asn-submit'))

    expect(await screen.findByText('Duplicate serial numbers are not allowed.')).toBeTruthy()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('reopens a rejected line on the stored QC decision', async () => {
    Element.prototype.scrollIntoView = jest.fn()
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: true, receivedQty: 5, movementIds: [] },
      response: new Response(null, { status: 200 }),
    })
    render(
      <ReceiveAsnLineDialog
        open
        onOpenChange={jest.fn()}
        access={access}
        asnId="11111111-1111-1111-1111-111111111111"
        warehouseId="22222222-2222-2222-2222-222222222222"
        line={{
          ...line,
          expectedQty: 5,
          receivedQty: 2,
          qcStatus: 'failed',
          rejectionReason: 'Damaged carton',
        }}
      />,
    )

    const reason = screen.getByTestId('receive-asn-rejection') as HTMLTextAreaElement
    expect(reason.value).toBe('Damaged carton')
    expect(screen.queryByTestId('combobox-Select staging or dock')).toBeNull()

    fireEvent.click(screen.getByTestId('receive-asn-qc'))
    expect(await screen.findByRole('option', { name: 'Failed' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'Passed' })).toBeNull()

    fireEvent.click(screen.getByTestId('receive-asn-submit'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
    const body = JSON.parse(String(mockApiCall.mock.calls[0][1].body)) as {
      qcStatus?: string
      rejectionReason?: string
    }
    expect(body.qcStatus).toBe('failed')
    expect(body.rejectionReason).toBe('Damaged carton')
  })
})
