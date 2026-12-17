/** @jest-environment node */
const execute = jest.fn()
const setIdempotencyKeyRequired = jest.fn()
const bumpIdempotencyEpoch = jest.fn()
const bumpReportRevision = jest.fn()
const attestBaseCurrency = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ execute }) }),
}))
jest.mock('../lib/scopeState', () => ({ setIdempotencyKeyRequired, bumpIdempotencyEpoch, bumpReportRevision }))
jest.mock('../lib/baseCurrencyFence', () => ({ attestBaseCurrency }))
jest.mock('../lib/idempotency', () => ({ sweepIdempotencyReceipts: jest.fn() }))

import commands from '../cli'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const STATE = { idempotencyEpoch: '1', reportRevision: '2', idempotencyKeyRequired: true, postingBaseCurrencyId: null }

const scopedCommands = [
  { command: 'idempotency-cutover', mutation: setIdempotencyKeyRequired },
  { command: 'bump-epoch', mutation: bumpIdempotencyEpoch },
  { command: 'invalidate-reports', mutation: bumpReportRevision },
  { command: 'attest-base-currency', mutation: attestBaseCurrency },
]

const run = (command: string) =>
  commands.find((entry) => entry.command === command)!.run(['--tenant', TENANT_ID, '--org', ORG_ID])

describe('ledger CLI scope validation', () => {
  let errorSpy: jest.SpyInstance
  let logSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    process.exitCode = undefined
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    setIdempotencyKeyRequired.mockResolvedValue(STATE)
    bumpIdempotencyEpoch.mockResolvedValue(STATE)
    bumpReportRevision.mockResolvedValue(STATE)
    attestBaseCurrency.mockResolvedValue({ ok: true, baseCurrencyId: 'base', alreadyAttested: false })
  })

  afterEach(() => {
    errorSpy.mockRestore()
    logSpy.mockRestore()
    process.exitCode = undefined
  })

  it.each(scopedCommands)('$command refuses an organization of another tenant', async ({ command, mutation }) => {
    execute.mockResolvedValue([{ tenant_id: OTHER_TENANT_ID, deleted_at: null }])
    await run(command)
    expect(mutation).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledWith(`Organization ${ORG_ID} does not belong to tenant ${TENANT_ID}`)
  })

  it.each(scopedCommands)('$command refuses a missing or deleted organization', async ({ command, mutation }) => {
    execute.mockResolvedValueOnce([])
    await run(command)
    execute.mockResolvedValueOnce([{ tenant_id: TENANT_ID, deleted_at: new Date() }])
    await run(command)
    expect(mutation).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
    expect(errorSpy).toHaveBeenCalledTimes(2)
    expect(errorSpy).toHaveBeenCalledWith(`Organization ${ORG_ID} not found`)
  })

  it.each(scopedCommands)('$command runs for an organization of the tenant', async ({ command, mutation }) => {
    execute.mockResolvedValue([{ tenant_id: TENANT_ID, deleted_at: null }])
    await run(command)
    expect(mutation).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBeUndefined()
    expect(errorSpy).not.toHaveBeenCalled()
  })
})
