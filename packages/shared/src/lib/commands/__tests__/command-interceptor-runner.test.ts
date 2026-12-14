import {
  matchesCommandPattern,
  runCommandInterceptorsBefore,
  runCommandInterceptorsAfter,
  runCommandInterceptorsBeforeUndo,
  runCommandInterceptorsAfterUndo,
  applyCommandInterceptorInput,
} from '../command-interceptor-runner'
import type { CommandInterceptor, CommandInterceptorContext, CommandInterceptorUndoContext } from '../command-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  applyAclFeatureOverrides,
  resetModuleContractOverridesForTests,
} from '@open-mercato/shared/modules/overrides'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})
const loggerError = createLogger('shared').error as jest.Mock


const baseContext: CommandInterceptorContext = {
  commandId: 'customers.create-person',
  auth: null,
  selectedOrganizationId: 'org-1',
  container: {} as any,
}

function makeInterceptor(overrides: Partial<CommandInterceptor> & { id: string }): CommandInterceptor {
  return {
    targetCommand: 'customers.*',
    priority: 50,
    ...overrides,
  }
}

describe('matchesCommandPattern', () => {
  it('matches global wildcard', () => {
    expect(matchesCommandPattern('*', 'customers.create-person')).toBe(true)
  })

  it('matches exact command', () => {
    expect(matchesCommandPattern('customers.create-person', 'customers.create-person')).toBe(true)
    expect(matchesCommandPattern('customers.create-person', 'customers.update-person')).toBe(false)
  })

  it('matches module wildcard', () => {
    expect(matchesCommandPattern('customers.*', 'customers.create-person')).toBe(true)
    expect(matchesCommandPattern('customers.*', 'customers.update-person')).toBe(true)
    expect(matchesCommandPattern('customers.*', 'sales.create-order')).toBe(false)
  })

  it('does not match partial prefix without wildcard', () => {
    expect(matchesCommandPattern('customers', 'customers.create-person')).toBe(false)
  })
})

describe('runCommandInterceptorsBefore', () => {
  afterEach(() => {
    resetModuleContractOverridesForTests()
  })

  it('returns ok when no interceptors match', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      targetCommand: 'sales.*',
      beforeExecute: jest.fn(),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.ok).toBe(true)
    expect(interceptor.beforeExecute).not.toHaveBeenCalled()
  })

  it('runs matching interceptors in priority order', async () => {
    const callOrder: string[] = []
    const i1 = makeInterceptor({
      id: 'i1',
      priority: 20,
      beforeExecute: jest.fn(async () => { callOrder.push('i1'); return { ok: true } }),
    })
    const i2 = makeInterceptor({
      id: 'i2',
      priority: 10,
      beforeExecute: jest.fn(async () => { callOrder.push('i2'); return { ok: true } }),
    })
    const result = await runCommandInterceptorsBefore([i1, i2], 'customers.create-person', {}, baseContext, [])
    expect(result.ok).toBe(true)
    expect(callOrder).toEqual(['i2', 'i1'])
  })

  it('stops on first rejection', async () => {
    const i1 = makeInterceptor({
      id: 'i1',
      priority: 10,
      beforeExecute: jest.fn().mockResolvedValue({ ok: false, message: 'Blocked' }),
    })
    const i2 = makeInterceptor({
      id: 'i2',
      priority: 20,
      beforeExecute: jest.fn(),
    })
    const result = await runCommandInterceptorsBefore([i1, i2], 'customers.create-person', {}, baseContext, [])
    expect(result.ok).toBe(false)
    expect(result.error?.message).toBe('Blocked')
    expect(i2.beforeExecute).not.toHaveBeenCalled()
  })

  // Issue #5045 — a rejection only carries transport information when the interceptor asks for it.
  it('omits status and body when the rejection carries no status', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeExecute: jest.fn().mockResolvedValue({ ok: false, message: 'Blocked' }),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.error).toEqual({ message: 'Blocked' })
  })

  it('propagates the status and derives a body from the message', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeExecute: jest.fn().mockResolvedValue({ ok: false, message: 'Missing required fields', status: 422 }),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.error).toEqual({
      message: 'Missing required fields',
      status: 422,
      body: { error: 'Missing required fields' },
    })
  })

  it('propagates an explicit body alongside the status', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeExecute: jest.fn().mockResolvedValue({
        ok: false,
        message: 'Blocked',
        status: 422,
        body: { error: 'Blocked', missingFields: ['vatId'] },
      }),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.error?.body).toEqual({ error: 'Blocked', missingFields: ['vatId'] })
  })

  it('falls back to the generated message when a status-carrying rejection has none', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeExecute: jest.fn().mockResolvedValue({ ok: false, status: 422 }),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.error).toEqual({
      message: 'Blocked by command interceptor: i1',
      status: 422,
      body: { error: 'Blocked by command interceptor: i1' },
    })
  })

  it('accumulates modified input', async () => {
    const i1 = makeInterceptor({
      id: 'i1',
      priority: 10,
      beforeExecute: jest.fn().mockResolvedValue({ ok: true, modifiedInput: { extra: 'from-i1' } }),
    })
    const i2 = makeInterceptor({
      id: 'i2',
      priority: 20,
      beforeExecute: jest.fn(async (input) => {
        expect((input as any).extra).toBe('from-i1')
        return { ok: true }
      }),
    })
    const result = await runCommandInterceptorsBefore([i1, i2], 'customers.create-person', { name: 'Test' }, baseContext, [])
    expect(result.ok).toBe(true)
    expect(result.modifiedInput).toEqual({ name: 'Test', extra: 'from-i1' })
  })

  it('collects removeInputKeys across interceptors without changing the input they see', async () => {
    const i1 = makeInterceptor({
      id: 'i1',
      priority: 10,
      beforeExecute: jest.fn().mockResolvedValue({ ok: true, removeInputKeys: ['salary'] }),
    })
    const i2 = makeInterceptor({
      id: 'i2',
      priority: 20,
      beforeExecute: jest.fn(async (input) => {
        expect((input as Record<string, unknown>).salary).toBe(100)
        return { ok: true, modifiedInput: { salary: 200, extra: 'x' }, removeInputKeys: ['ssn', 'salary', ''] }
      }),
    })
    const result = await runCommandInterceptorsBefore(
      [i1, i2], 'customers.create-person', { name: 'Test', salary: 100, ssn: '1' }, baseContext, [],
    )
    expect(result.ok).toBe(true)
    expect(result.removeInputKeys).toEqual(['salary', 'ssn'])
    expect(applyCommandInterceptorInput({ name: 'Test', salary: 100, ssn: '1' }, result)).toEqual({ name: 'Test', extra: 'x' })
  })

  it('omits removeInputKeys when no interceptor removes anything', async () => {
    const interceptor = makeInterceptor({ id: 'i1', beforeExecute: jest.fn().mockResolvedValue({ ok: true }) })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', { a: 1 }, baseContext, [])
    expect(result).not.toHaveProperty('removeInputKeys')
    expect(result.modifiedInput).toBeUndefined()
  })

  it('collects metadata by interceptor ID', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeExecute: jest.fn().mockResolvedValue({ ok: true, metadata: { startTime: 123 } }),
    })
    const result = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(result.metadataByInterceptor.get('i1')).toEqual({ startTime: 123 })
  })

  it('filters by ACL features', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      features: ['premium.audit'],
      beforeExecute: jest.fn().mockResolvedValue({ ok: false }),
    })

    const withoutFeature = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, [])
    expect(withoutFeature.ok).toBe(true)

    const withFeature = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, ['premium.audit'])
    expect(withFeature.ok).toBe(false)
  })

  it('accepts wildcard ACL features', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      features: ['premium.audit'],
      beforeExecute: jest.fn().mockResolvedValue({ ok: false, message: 'Blocked by wildcard' }),
    })

    const withWildcard = await runCommandInterceptorsBefore([interceptor], 'customers.create-person', {}, baseContext, ['premium.*'])

    expect(withWildcard.ok).toBe(false)
    expect(withWildcard.error?.message).toBe('Blocked by wildcard')
  })

  it('does not run an interceptor gated by a nulled ACL feature', async () => {
    applyAclFeatureOverrides({ 'premium.audit': null })
    const interceptor = makeInterceptor({
      id: 'i1',
      features: ['premium.audit'],
      beforeExecute: jest.fn().mockResolvedValue({ ok: false }),
    })

    const result = await runCommandInterceptorsBefore(
      [interceptor],
      'customers.create-person',
      {},
      baseContext,
      ['*', 'premium.audit'],
    )

    expect(result.ok).toBe(true)
    expect(interceptor.beforeExecute).not.toHaveBeenCalled()
  })
})

describe('runCommandInterceptorsAfter', () => {
  it('runs afterExecute with metadata from before phase', async () => {
    const afterFn = jest.fn().mockResolvedValue(undefined)
    const interceptor = makeInterceptor({ id: 'i1', afterExecute: afterFn })
    const metadata = new Map([['i1', { startTime: 123 }]])
    await runCommandInterceptorsAfter([interceptor], 'customers.create-person', {}, { id: '1' }, baseContext, [], metadata)
    expect(afterFn).toHaveBeenCalled()
    const contextArg = afterFn.mock.calls[0][2]
    expect(contextArg.metadata).toEqual({ startTime: 123 })
  })

  it('swallows errors from afterExecute', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      afterExecute: jest.fn().mockRejectedValue(new Error('boom')),
    })
    loggerError.mockClear()
    const metadata = new Map<string, Record<string, unknown>>()
    await runCommandInterceptorsAfter([interceptor], 'customers.create-person', {}, {}, baseContext, [], metadata)
    expect(loggerError).toHaveBeenCalled()
  })
})

describe('runCommandInterceptorsBeforeUndo', () => {
  const undoContext: CommandInterceptorUndoContext = {
    input: { name: 'Test' },
    logEntry: { id: 'log-1' },
    undoToken: 'token-1',
  }

  it('returns ok when no interceptor blocks', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeUndo: jest.fn().mockResolvedValue({ ok: true }),
    })
    const result = await runCommandInterceptorsBeforeUndo([interceptor], 'customers.create-person', undoContext, baseContext, [])
    expect(result.ok).toBe(true)
  })

  it('stops on rejection', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeUndo: jest.fn().mockResolvedValue({ ok: false, message: 'Cannot undo' }),
    })
    const result = await runCommandInterceptorsBeforeUndo([interceptor], 'customers.create-person', undoContext, baseContext, [])
    expect(result.ok).toBe(false)
    expect(result.error?.message).toBe('Cannot undo')
  })

  // Issue #5045 — the undo path shares the before-result contract, so it carries a status too.
  it('omits status and body when the undo rejection carries no status', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeUndo: jest.fn().mockResolvedValue({ ok: false, message: 'Cannot undo' }),
    })
    const result = await runCommandInterceptorsBeforeUndo([interceptor], 'customers.create-person', undoContext, baseContext, [])
    expect(result.error).toEqual({ message: 'Cannot undo' })
  })

  it('propagates the status and body of an undo rejection', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      beforeUndo: jest.fn().mockResolvedValue({ ok: false, message: 'Cannot undo a settled invoice', status: 409 }),
    })
    const result = await runCommandInterceptorsBeforeUndo([interceptor], 'customers.create-person', undoContext, baseContext, [])
    expect(result.error).toEqual({
      message: 'Cannot undo a settled invoice',
      status: 409,
      body: { error: 'Cannot undo a settled invoice' },
    })
  })
})

describe('runCommandInterceptorsAfterUndo', () => {
  const undoContext: CommandInterceptorUndoContext = {
    input: { name: 'Test' },
    logEntry: { id: 'log-1' },
    undoToken: 'token-1',
  }

  it('swallows errors from afterUndo', async () => {
    const interceptor = makeInterceptor({
      id: 'i1',
      afterUndo: jest.fn().mockRejectedValue(new Error('boom')),
    })
    loggerError.mockClear()
    const metadata = new Map<string, Record<string, unknown>>()
    await runCommandInterceptorsAfterUndo([interceptor], 'customers.create-person', undoContext, baseContext, [], metadata)
    expect(loggerError).toHaveBeenCalled()
  })
})

describe('applyCommandInterceptorInput', () => {
  it('returns the original input reference when nothing changed', () => {
    const input = { a: 1 }
    expect(applyCommandInterceptorInput(input, {})).toBe(input)
    expect(applyCommandInterceptorInput(input, { removeInputKeys: [] })).toBe(input)
  })

  it('shallow-merges modifiedInput exactly as before when no keys are removed', () => {
    expect(applyCommandInterceptorInput({ a: 1, b: 2 }, { modifiedInput: { b: 3, c: 4 } })).toEqual({ a: 1, b: 3, c: 4 })
  })

  it('removes keys after merging modifications, without mutating the original input', () => {
    const input = { a: 1, b: 2 }
    const next = applyCommandInterceptorInput(input, { modifiedInput: { b: 3, c: 4 }, removeInputKeys: ['b', 'missing'] })
    expect(next).toEqual({ a: 1, c: 4 })
    expect(input).toEqual({ a: 1, b: 2 })
  })
})
