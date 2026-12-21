import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  canManageSalesOrders,
  createOrderLineFixture,
  createSalesOrderFixture,
  createShipmentFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  listClaimLines,
  readClaim,
  readClaimMaybe,
  requestJson,
  submitAndExpect,
  transitionAndExpect,
  uniqueLabel,
  updateClaimLine,
  type ClaimItem,
} from './helpers'

type AuditAction = {
  id: string
  commandId: string
  executionState: string
  undoToken: string | null
}

type ClaimActionItem = ClaimItem & {
  returnLabelUrl?: string | null
  returnTrackingNumber?: string | null
  returnCarrier?: string | null
  salesReturnId?: string | null
  creditMemoId?: string | null
}

async function readActionLog(
  request: APIRequestContext,
  token: string,
  claimId: string,
  commandId: string,
): Promise<AuditAction> {
  const response = await requestJson(
    request,
    'GET',
    `/api/audit_logs/audit-logs/actions?resourceId=${claimId}&undoableOnly=true`,
    token,
  )
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<{ items?: AuditAction[] }>(response)
  const entry = body?.items?.find((item) => item.commandId === commandId && item.executionState === 'done')
  expect(entry?.undoToken, `expected undoable audit log for ${commandId}`).toBeTruthy()
  return entry!
}

async function readActionState(
  request: APIRequestContext,
  token: string,
  claimId: string,
  logId: string,
): Promise<string | undefined> {
  const response = await requestJson(
    request,
    'GET',
    `/api/audit_logs/audit-logs/actions?resourceId=${claimId}`,
    token,
  )
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<{ items?: AuditAction[] }>(response)
  return body?.items?.find((item) => item.id === logId)?.executionState
}

async function undoAction(request: APIRequestContext, token: string, undoToken: string): Promise<void> {
  const response = await requestJson(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', token, { undoToken })
  expect(response.status(), await response.text()).toBe(200)
}

async function redoAction(
  request: APIRequestContext,
  token: string,
  logId: string,
  expectedUpdatedAt?: string | null,
) {
  return requestJson(request, 'POST', '/api/audit_logs/audit-logs/actions/redo', token, { logId }, expectedUpdatedAt)
}

async function readClaimActionItem(
  request: APIRequestContext,
  token: string,
  claimId: string,
): Promise<ClaimActionItem> {
  return readClaim(request, token, claimId) as Promise<ClaimActionItem>
}

// Kept local so this spec cherry-picks cleanly to release/v0.9.x, which lacks cleanupReceivingClaimFixture.
async function deleteReceivedClaimFixture(
  request: APIRequestContext,
  token: string,
  claimId: string | null,
): Promise<void> {
  if (!claimId) return
  let claim = await readClaimMaybe(request, token, claimId)
  if (!claim) return
  if (claim.status === 'received' || claim.status === 'inspecting') {
    for (const line of await listClaimLines(request, token, claimId)) {
      if (!line.id) continue
      const response = await requestJson(
        request,
        'DELETE',
        `/api/warranty_claims/lines?id=${encodeURIComponent(line.id)}`,
        token,
        undefined,
        line.updatedAt,
      )
      expect(response.status(), await response.text()).toBe(200)
    }
    if (claim.status === 'received') {
      claim = await transitionAndExpect(request, token, claim, 'inspecting')
    }
    claim = await transitionAndExpect(request, token, claim, 'resolved')
    claim = await transitionAndExpect(request, token, claim, 'closed')
    await transitionAndExpect(request, token, claim, 'in_review')
  }
  await cancelThenDeleteClaimIfPossible(request, token, claimId)
  expect(await readClaimMaybe(request, token, claimId), 'cleanup should remove the claim fixture').toBeNull()
}

test.describe('TC-WC-8013: claim-level action redo after undo with body updatedAt', () => {
  test('redoes set_return_label after undo, rejects stale redo headers, and honors current redo headers', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-8013-label')
    const createdClaimIds: string[] = []

    try {
      for (const mode of ['no-header', 'current-header'] as const) {
        let claim = await createClaimFixture(request, token, {
          claimType: 'return',
          customerName: `QA WC Redo Label ${stamp}-${mode}`,
          reasonCode: 'damaged',
          currencyCode: 'USD',
        })
        createdClaimIds.push(claim.id!)
        claim = await submitAndExpect(request, token, claim)
        claim = await transitionAndExpect(request, token, claim, 'in_review')
        claim = await transitionAndExpect(request, token, claim, 'approved')

        const before = await readClaimActionItem(request, token, claim.id!)
        expect(before.updatedAt).toBeTruthy()
        const labelUrl = `https://labels.test.invalid/${stamp}-${mode}.pdf`
        const trackingNumber = `TRK-${stamp}-${mode}`
        const carrier = `Carrier ${stamp}`

        const saveResponse = await requestJson(
          request,
          'POST',
          '/api/warranty_claims/return-label',
          token,
          {
            claimId: claim.id,
            manual: true,
            labelUrl,
            trackingNumber,
            carrier,
            updatedAt: before.updatedAt,
          },
          before.updatedAt,
        )
        expect(saveResponse.status(), await saveResponse.text()).toBe(200)

        const log = await readActionLog(request, token, claim.id!, 'warranty_claims.claim.set_return_label')
        await undoAction(request, token, log.undoToken!)

        const undone = await readClaimActionItem(request, token, claim.id!)
        expect(undone.updatedAt).not.toBe(before.updatedAt)
        expect(undone.returnTrackingNumber ?? null).toBeNull()
        expect(undone.returnCarrier ?? null).toBeNull()
        expect(undone.returnLabelUrl ?? null).toBeNull()

        if (mode === 'no-header') {
          const staleRedo = await redoAction(request, token, log.id, before.updatedAt)
          expect(staleRedo.status(), await staleRedo.text()).toBe(409)
          const staleBody = await readJsonSafe<{ code?: string }>(staleRedo)
          expect(staleBody?.code).toBe('optimistic_lock_conflict')
          expect(await readActionState(request, token, claim.id!, log.id)).toBe('undone')
          const stillUndone = await readClaimActionItem(request, token, claim.id!)
          expect(stillUndone.returnTrackingNumber ?? null).toBeNull()
        }

        const redoResponse = await redoAction(
          request,
          token,
          log.id,
          mode === 'current-header' ? undone.updatedAt : undefined,
        )
        expect(redoResponse.status(), await redoResponse.text()).toBe(200)

        const restored = await readClaimActionItem(request, token, claim.id!)
        expect(restored.returnLabelUrl).toBe(labelUrl)
        expect(restored.returnTrackingNumber).toBe(trackingNumber)
        expect(restored.returnCarrier).toBe(carrier)
        expect(await readActionState(request, token, claim.id!, log.id)).toBe('redone')
      }
    } finally {
      for (const claimId of createdClaimIds) {
        await cancelThenDeleteClaimIfPossible(request, token, claimId)
      }
    }
  })

  test('redoes create_sales_return after undo when the original body included updatedAt', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-8013-return')
    let orderId: string | null = null
    let claimId: string | null = null
    const salesReturnIds = new Set<string>()
    let redoneSalesReturnId: string | null = null

    try {
      if (!(await canManageSalesOrders(request, token))) {
        test.skip(true, 'sales order management is unavailable for the admin role on this database')
      }
      orderId = await createSalesOrderFixture(request, token)
      const orderLineId = await createOrderLineFixture(request, token, orderId, {
        name: `WC-8013 return line ${stamp}`,
        quantity: 2,
      })
      await createShipmentFixture(request, token, orderId, [{ orderLineId, quantity: 2 }])

      let claim = await createClaimFixture(request, token, {
        claimType: 'return',
        channel: 'staff',
        orderId,
        currencyCode: 'USD',
        lines: [{ lineNo: 1, sku: `WC-8013-${stamp}`, productName: 'QA redo sales return product', qtyClaimed: 1, orderLineId }],
      })
      claimId = claim.id!
      claim = await submitAndExpect(request, token, claim)
      claim = await transitionAndExpect(request, token, claim, 'in_review')
      const [line] = await listClaimLines(request, token, claim.id!)
      const approve = await updateClaimLine(
        request,
        token,
        { id: line!.id, claimId: claim.id, lineStatus: 'approved', qtyApproved: 1 },
        line!.updatedAt,
      )
      expect(approve.status(), await approve.text()).toBe(200)
      claim = await transitionAndExpect(request, token, claim, 'approved')

      const before = await readClaimActionItem(request, token, claim.id!)
      const createResponse = await requestJson(
        request,
        'POST',
        '/api/warranty_claims/sales-return',
        token,
        { claimId: claim.id, updatedAt: before.updatedAt },
        before.updatedAt,
      )
      const createBody = await readJsonSafe<{ salesReturnId?: string }>(createResponse)
      expect(createResponse.status(), JSON.stringify(createBody)).toBe(200)
      expect(createBody?.salesReturnId).toBeTruthy()
      salesReturnIds.add(createBody!.salesReturnId!)

      const log = await readActionLog(request, token, claim.id!, 'warranty_claims.claim.create_sales_return')
      await undoAction(request, token, log.undoToken!)

      const undone = await readClaimActionItem(request, token, claim.id!)
      expect(undone.updatedAt).not.toBe(before.updatedAt)
      expect(undone.salesReturnId ?? null).toBeNull()

      const staleRedo = await redoAction(request, token, log.id, before.updatedAt)
      expect(staleRedo.status(), await staleRedo.text()).toBe(409)
      const staleBody = await readJsonSafe<{ code?: string }>(staleRedo)
      expect(staleBody?.code).toBe('optimistic_lock_conflict')
      expect(await readActionState(request, token, claim.id!, log.id)).toBe('undone')
      expect((await readClaimActionItem(request, token, claim.id!)).salesReturnId ?? null).toBeNull()

      const redoResponse = await redoAction(request, token, log.id)
      expect(redoResponse.status(), await redoResponse.text()).toBe(200)

      const restored = await readClaimActionItem(request, token, claim.id!)
      expect(restored.salesReturnId).toBeTruthy()
      redoneSalesReturnId = restored.salesReturnId!
      salesReturnIds.add(restored.salesReturnId!)
      const readReturn = await apiRequest(request, 'GET', `/api/sales/returns?orderId=${encodeURIComponent(orderId)}`, { token })
      expect(readReturn.status(), await readReturn.text()).toBe(200)
      const returnBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(readReturn)
      expect(returnBody?.items?.some((item) => item.id === restored.salesReturnId)).toBe(true)
      expect(await readActionState(request, token, claim.id!, log.id)).toBe('redone')
    } finally {
      try {
        if (orderId) {
          for (const salesReturnId of salesReturnIds) {
            const deleteResponse = await apiRequest(
              request,
              'DELETE',
              `/api/sales/returns?id=${encodeURIComponent(salesReturnId)}&orderId=${encodeURIComponent(orderId)}`,
              { token },
            )
            if (salesReturnId === redoneSalesReturnId) {
              expect(deleteResponse.status(), await deleteResponse.text()).toBe(200)
            } else {
              expect([200, 404], await deleteResponse.text()).toContain(deleteResponse.status())
            }
          }
        }
      } finally {
        try {
          await cancelThenDeleteClaimIfPossible(request, token, claimId)
        } finally {
          if (orderId) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
        }
      }
    }
  })

  test('redoes create_credit_memo after undo when the original body included updatedAt', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-8013-memo')
    let orderId: string | null = null
    let claimId: string | null = null
    const creditMemoIds = new Set<string>()

    try {
      if (!(await canManageSalesOrders(request, token))) {
        test.skip(true, 'sales order management is unavailable for the admin role on this database')
      }
      orderId = await createSalesOrderFixture(request, token)
      const orderLineId = await createOrderLineFixture(request, token, orderId, {
        name: `WC-8013 credit line ${stamp}`,
        quantity: 2,
        unitPriceNet: 100,
        unitPriceGross: 123,
        taxRate: 23,
      })

      let claim = await createClaimFixture(request, token, {
        claimType: 'return',
        channel: 'staff',
        orderId,
        currencyCode: 'USD',
        lines: [{ lineNo: 1, sku: `WC-8013-${stamp}`, productName: 'QA redo credit memo product', qtyClaimed: 1, orderLineId }],
      })
      claimId = claim.id!
      claim = await submitAndExpect(request, token, claim)
      claim = await transitionAndExpect(request, token, claim, 'in_review')
      const [line] = await listClaimLines(request, token, claim.id!)
      const approve = await updateClaimLine(
        request,
        token,
        { id: line!.id, claimId: claim.id, lineStatus: 'approved', qtyApproved: 1, disposition: 'credit' },
        line!.updatedAt,
      )
      expect(approve.status(), await approve.text()).toBe(200)
      claim = await transitionAndExpect(request, token, claim, 'approved')
      claim = await transitionAndExpect(request, token, claim, 'awaiting_return')
      claim = await transitionAndExpect(request, token, claim, 'received')
      const [receivedLine] = await listClaimLines(request, token, claim.id!)
      const receive = await updateClaimLine(
        request,
        token,
        { id: receivedLine!.id, claimId: claim.id, lineStatus: 'received', qtyReceived: 1 },
        receivedLine!.updatedAt,
      )
      expect(receive.status(), await receive.text()).toBe(200)

      const before = await readClaimActionItem(request, token, claim.id!)
      const createResponse = await requestJson(
        request,
        'POST',
        '/api/warranty_claims/credit-memo',
        token,
        { claimId: claim.id, updatedAt: before.updatedAt },
        before.updatedAt,
      )
      const createBody = await readJsonSafe<{ creditMemoId?: string }>(createResponse)
      expect(createResponse.status(), JSON.stringify(createBody)).toBe(200)
      expect(createBody?.creditMemoId).toBeTruthy()
      creditMemoIds.add(createBody!.creditMemoId!)

      const log = await readActionLog(request, token, claim.id!, 'warranty_claims.claim.create_credit_memo')
      await undoAction(request, token, log.undoToken!)

      const undone = await readClaimActionItem(request, token, claim.id!)
      expect(undone.updatedAt).not.toBe(before.updatedAt)
      expect(undone.creditMemoId ?? null).toBeNull()

      const staleRedo = await redoAction(request, token, log.id, before.updatedAt)
      expect(staleRedo.status(), await staleRedo.text()).toBe(409)
      const staleBody = await readJsonSafe<{ code?: string }>(staleRedo)
      expect(staleBody?.code).toBe('optimistic_lock_conflict')
      expect(await readActionState(request, token, claim.id!, log.id)).toBe('undone')
      expect((await readClaimActionItem(request, token, claim.id!)).creditMemoId ?? null).toBeNull()

      const redoResponse = await redoAction(request, token, log.id)
      expect(redoResponse.status(), await redoResponse.text()).toBe(200)

      const restored = await readClaimActionItem(request, token, claim.id!)
      expect(restored.creditMemoId).toBeTruthy()
      creditMemoIds.add(restored.creditMemoId!)
      const readMemo = await apiRequest(request, 'GET', `/api/sales/credit-memos?id=${restored.creditMemoId}`, { token })
      expect(readMemo.status(), await readMemo.text()).toBe(200)
      const memoBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(readMemo)
      expect(memoBody?.items?.some((item) => item.id === restored.creditMemoId)).toBe(true)
      expect(await readActionState(request, token, claim.id!, log.id)).toBe('redone')
    } finally {
      try {
        await deleteReceivedClaimFixture(request, token, claimId)
      } finally {
        for (const creditMemoId of creditMemoIds) {
          await deleteSalesEntityIfExists(request, token, '/api/sales/credit-memos', creditMemoId)
        }
        if (orderId) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
    }
  })
})
