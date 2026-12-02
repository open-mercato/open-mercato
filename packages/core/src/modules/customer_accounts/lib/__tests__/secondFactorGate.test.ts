import { asFunction, asValue, createContainer } from 'awilix'
import { NextResponse } from 'next/server'
import {
  CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY,
  applySecondFactorGateDecision,
  resolveCustomerSecondFactorGate,
  type CustomerAuthSecondFactorGate,
} from '../secondFactorGate'

const passingGate: CustomerAuthSecondFactorGate = {
  evaluate: async () => ({ action: 'pass' }),
}

describe('resolveCustomerSecondFactorGate', () => {
  it('returns null when no gate is registered', () => {
    const container = createContainer()
    expect(resolveCustomerSecondFactorGate(container)).toBeNull()
  })

  it('returns null when the resolver throws an unregistered-resolution error', () => {
    const resolver = {
      resolve: () => {
        const error = new Error(`Could not resolve '${CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY}'.`)
        error.name = 'AwilixResolutionError'
        throw error
      },
    }
    expect(resolveCustomerSecondFactorGate(resolver)).toBeNull()
  })

  it('propagates construction errors of a registered gate so callers fail closed', () => {
    const container = createContainer()
    container.register(
      CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY,
      asFunction(() => {
        throw new Error('gate construction failed')
      }),
    )
    expect(() => resolveCustomerSecondFactorGate(container)).toThrow('gate construction failed')
  })

  it('returns null when the registered value has no evaluate function', () => {
    const container = createContainer()
    container.register(CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY, asValue({ evaluate: 'nope' }))
    expect(resolveCustomerSecondFactorGate(container)).toBeNull()
  })

  it('returns the registered gate', () => {
    const container = createContainer()
    container.register(CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY, asValue(passingGate))
    expect(resolveCustomerSecondFactorGate(container)).toBe(passingGate)
  })
})

describe('applySecondFactorGateDecision', () => {
  it('returns null and leaves the response untouched for pass', () => {
    const res = NextResponse.json({ ok: true })
    expect(applySecondFactorGateDecision({ action: 'pass' }, res)).toBeNull()
    expect(res.cookies.getAll()).toHaveLength(0)
  })

  it('sets gate cookies and clears customer auth cookies on intercept', () => {
    const body = { ok: true, mfa_required: true }
    const res = NextResponse.json(body, { status: 200 })
    const result = applySecondFactorGateDecision(
      {
        action: 'intercept',
        status: 200,
        body,
        cookies: [
          { name: 'customer_mfa_pending', value: 'jwt-value', maxAgeSeconds: 600, path: '/api/security/portal/mfa' },
        ],
      },
      res,
    )
    expect(result).toBe(res)
    const pending = res.cookies.get('customer_mfa_pending')
    expect(pending).toMatchObject({
      value: 'jwt-value',
      httpOnly: true,
      sameSite: 'lax',
      path: '/api/security/portal/mfa',
      maxAge: 600,
    })
    for (const name of ['customer_auth_token', 'customer_session_token']) {
      expect(res.cookies.get(name)).toMatchObject({ value: '', maxAge: 0, path: '/', httpOnly: true })
    }
  })

  it('rejects gate cookies outside the customer_mfa_ namespace without setting any cookie', () => {
    const res = NextResponse.json({ ok: true })
    expect(() =>
      applySecondFactorGateDecision(
        {
          action: 'intercept',
          status: 200,
          body: {},
          cookies: [
            { name: 'customer_mfa_pending', value: 'ok', maxAgeSeconds: 600, path: '/' },
            { name: 'customer_auth_token', value: 'forged', maxAgeSeconds: 600, path: '/' },
          ],
        },
        res,
      ),
    ).toThrow('[internal]')
    expect(res.cookies.getAll()).toHaveLength(0)
  })
})
