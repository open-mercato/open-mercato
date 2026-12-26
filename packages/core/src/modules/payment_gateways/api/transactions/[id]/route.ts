import { IsolationLevel } from '@mikro-orm/core'
import { readTransactionMoney } from '../../../lib/transaction-money'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { IntegrationLogService } from '../../../../integrations/lib/log-service'
<<<<<<< HEAD
import { GatewayTransaction, GatewayPaymentOperation } from '../../../data/entities'
import { readGatewayMetadata, readWebhookLog } from '../../../lib/transaction-fields'
=======
import { GatewayPaymentOperation, GatewayTransaction } from '../../../data/entities'
import { readPaymentOperationReconciliation } from '../../../lib/payment-operation-idempotency'
import { sanitizeGatewayMetadataForResponse } from '../../../lib/metadata-sanitizer'
import { readWebhookLog } from '../../../lib/transaction-fields'
import { readTransactionMoney } from '../../../lib/transaction-money'
>>>>>>> 4b96a55b92 (fix(payment_gateways): redact buyer PII and secrets from transaction metadata (#13911) (#14181))
import { paymentGatewaysTag } from '../../openapi'

export const metadata = {
  path: '/payment_gateways/transactions/[id]',
  GET: { requireAuth: true, requireFeatures: ['payment_gateways.view'] },
}

function toIsoString(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    return value
  }
  const parsed = new Date(value as string | number)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const resolvedParams = await params
  const transactionId = resolvedParams?.id
  if (!transactionId) {
    return NextResponse.json({ error: 'Transaction id is required' }, { status: 400 })
  }

  const { resolve } = await createRequestContainer()
  const scope = { organizationId: auth.orgId as string, tenantId: auth.tenantId }
  const em = resolve('em') as EntityManager
  const integrationLogService = resolve('integrationLogService') as IntegrationLogService
  const payment = await em.transactional(async (readEm) => {
    const transaction = await findOneWithDecryption(
      readEm, GatewayTransaction, { id: transactionId, ...scope, deletedAt: null }, undefined, scope,
    )
    if (!transaction) return null
    const operationScope = { transactionId: transaction.id, ...scope }
    const operationRows = await findWithDecryption(
      readEm, GatewayPaymentOperation, { ...operationScope, status: 'succeeded' },
      { orderBy: { updatedAt: 'desc', id: 'desc' }, limit: 100 }, scope,
    )
    const outstandingCapture = await findOneWithDecryption(readEm, GatewayPaymentOperation, {
      ...operationScope,
      operationType: 'capture',
      reservedAmount: { $ne: null },
      status: { $ne: 'succeeded' },
    }, undefined, scope)
    const outstandingRefund = await findOneWithDecryption(readEm, GatewayPaymentOperation, {
      ...operationScope,
      operationType: 'refund',
      status: { $ne: 'succeeded' },
    }, undefined, scope)
    return { transaction, operationRows, hasOutstandingCapture: outstandingCapture != null, hasOutstandingRefund: outstandingRefund != null }
  }, { clear: true, isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })

  if (!payment) {
    return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
  }

  const { transaction, operationRows, hasOutstandingCapture, hasOutstandingRefund } = payment
  const integrationId = `gateway_${transaction.providerKey}`
  const [{ items: logRows }, paymentMoney] = await Promise.all([
    integrationLogService.query(
      {
        integrationId,
        entityType: 'payment_transaction',
        entityId: transactionId,
        page: 1,
        pageSize: 100,
      },
      scope,
    ),
    readTransactionMoney(transaction, operationRows, {
      hasOutstandingCapture,
      hasOutstandingRefund,
      operationHistoryIsComplete: operationRows.length < 100,
    }),
  ])
  return NextResponse.json({
    transaction: {
      id: transaction.id,
      paymentId: transaction.paymentId,
      providerKey: transaction.providerKey,
      providerSessionId: transaction.providerSessionId ?? null,
      gatewayPaymentId: transaction.gatewayPaymentId ?? null,
      gatewayRefundId: transaction.gatewayRefundId ?? null,
      unifiedStatus: transaction.unifiedStatus,
      gatewayStatus: transaction.gatewayStatus ?? null,
      redirectUrl: transaction.redirectUrl ?? null,
      amount: transaction.amount,
      currencyCode: transaction.currencyCode,
      ...paymentMoney,
      gatewayMetadata: sanitizeGatewayMetadataForResponse(transaction.gatewayMetadata),
      webhookLog: readWebhookLog(transaction.webhookLog),
      lastWebhookAt: toIsoString(transaction.lastWebhookAt),
      lastPolledAt: toIsoString(transaction.lastPolledAt),
      expiresAt: toIsoString(transaction.expiresAt),
      createdAt: toIsoString(transaction.createdAt),
      updatedAt: toIsoString(transaction.updatedAt),
    },
    logs: logRows.map((row) => ({
      id: row.id,
      integrationId: row.integrationId,
      runId: row.runId ?? null,
      scopeEntityType: row.scopeEntityType ?? null,
      scopeEntityId: row.scopeEntityId ?? null,
      level: row.level,
      message: row.message,
      code: row.code ?? null,
      payload: row.payload ?? null,
      createdAt: toIsoString(row.createdAt),
    })),
  })
}

export const openApi = {
  tags: [paymentGatewaysTag],
  summary: 'Get payment transaction details',
  methods: {
    GET: {
      summary: 'Get payment transaction details',
      tags: [paymentGatewaysTag],
      responses: [
        { status: 200, description: 'Payment transaction details, including captured and refundable money when the amounts can be determined from the recorded settlement' },
        { status: 404, description: 'Transaction not found' },
      ],
    },
  },
}

export default GET
