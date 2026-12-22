import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Cart } from '../../data/entities'
import {
  CART_APPROVAL_WITHDRAW_FAILED,
  CART_QUOTE_CONVERSION_POLICY_FAILED,
  clearAwaitingApproval,
  resolveQuoteConversionApprovalDecision,
  withdrawPendingCartApproval,
} from '../approvalLifecycle'

const scopeCart = { tenantId: 'tenant-1', organizationId: 'org-1', approvalId: 'approval-1' }
const policyInput = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  cartId: 'cart-1',
  approvalId: 'approval-1',
  salesQuoteId: 'quote-1',
}

function withTelemetryReporter(): { reportError: jest.Mock; unregister: () => void } {
  const reportError = jest.fn()
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, operation) => operation(),
    recordHttpDuration: () => undefined,
    reportError,
    shutdown: async () => undefined,
  })
  return { reportError, unregister }
}

function serviceError(code: string) {
  return { name: 'CustomerPurchaseApprovalServiceError', code, message: code }
}

describe('withdrawPendingCartApproval (§9a.4, I9)', () => {
  it('withdraws as the system with the given reason', async () => {
    const service = { withdrawApproval: jest.fn(async () => ({})) }
    await expect(withdrawPendingCartApproval(service, scopeCart, 'cart_merged')).resolves.toBe(true)
    expect(service.withdrawApproval).toHaveBeenCalledWith({
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
      approvalId: 'approval-1',
      actor: { actorType: 'system', reason: 'cart_merged' },
    })
  })

  it('does nothing without a service or an approval id', async () => {
    const service = { withdrawApproval: jest.fn() }
    await expect(withdrawPendingCartApproval(null, scopeCart, 'cart_expired')).resolves.toBe(false)
    await expect(withdrawPendingCartApproval(service, { ...scopeCart, approvalId: null }, 'cart_expired')).resolves.toBe(false)
    expect(service.withdrawApproval).not.toHaveBeenCalled()
  })

  it.each(['approval_not_pending', 'approval_not_found'])('counts %s as settled', async (code) => {
    const telemetry = withTelemetryReporter()
    try {
      const service = { withdrawApproval: jest.fn(async () => Promise.reject(serviceError(code))) }
      await expect(withdrawPendingCartApproval(service, scopeCart, 'cart_purged')).resolves.toBe(true)
      expect(telemetry.reportError).not.toHaveBeenCalled()
    } finally {
      telemetry.unregister()
    }
  })

  it('reports any other failure and answers false without throwing', async () => {
    const telemetry = withTelemetryReporter()
    try {
      const failure = new Error('connection reset')
      const service = { withdrawApproval: jest.fn(async () => Promise.reject(failure)) }
      await expect(withdrawPendingCartApproval(service, scopeCart, 'cart_expired')).resolves.toBe(false)
      expect(telemetry.reportError).toHaveBeenCalledWith(failure, { module: 'cart', code: CART_APPROVAL_WITHDRAW_FAILED })
    } finally {
      telemetry.unregister()
    }
  })
})

describe('clearAwaitingApproval (§9a.5)', () => {
  it('clears only the flag, only while approval_id still names the approval, in scope', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    const em = { nativeUpdate } as unknown as EntityManager
    const now = new Date('2026-12-22T10:00:00.000Z')
    await expect(
      clearAwaitingApproval(em, { id: 'cart-1', tenantId: 'tenant-1', organizationId: 'org-1' }, 'approval-1', now),
    ).resolves.toBe(1)
    expect(nativeUpdate).toHaveBeenCalledWith(
      Cart,
      {
        id: 'cart-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        approvalId: 'approval-1',
        awaitingApprovalSince: { $ne: null },
      },
      { awaitingApprovalSince: null, updatedAt: now },
    )
  })
})

describe('resolveQuoteConversionApprovalDecision (RL-37)', () => {
  function containerWith(policy?: unknown) {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    if (policy !== undefined) container.register({ cartQuoteConversionApprovalPolicy: asValue(policy) })
    return container
  }

  it('withdraws when no policy is registered', async () => {
    await expect(resolveQuoteConversionApprovalDecision(containerWith(), policyInput)).resolves.toBe('withdraw')
  })

  it('keeps when the policy says keep, sync or async', async () => {
    const policy = jest.fn(async () => 'keep' as const)
    await expect(resolveQuoteConversionApprovalDecision(containerWith(policy), policyInput)).resolves.toBe('keep')
    expect(policy).toHaveBeenCalledWith(policyInput)
    await expect(resolveQuoteConversionApprovalDecision(containerWith(() => 'keep'), policyInput)).resolves.toBe('keep')
  })

  it('withdraws on any other answer', async () => {
    await expect(resolveQuoteConversionApprovalDecision(containerWith(() => 'maybe'), policyInput)).resolves.toBe('withdraw')
  })

  it('reports a throwing policy and withdraws', async () => {
    const telemetry = withTelemetryReporter()
    try {
      const failure = new Error('policy failed')
      const policy = () => {
        throw failure
      }
      await expect(resolveQuoteConversionApprovalDecision(containerWith(policy), policyInput)).resolves.toBe('withdraw')
      expect(telemetry.reportError).toHaveBeenCalledWith(failure, { module: 'cart', code: CART_QUOTE_CONVERSION_POLICY_FAILED })
    } finally {
      telemetry.unregister()
    }
  })
})
