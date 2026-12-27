/** @jest-environment node */
const enqueue = jest.fn(async () => 'queued-1')
const createJob = jest.fn(async () => ({ id: 'progress-job-1' }))
let progressEnabled = true

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'progressService' && progressEnabled) return { createJob }
    throw new Error(`[internal] Could not resolve ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
    t: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('../lib/time-tracking/reapplyRounding', () => {
  const actual = jest.requireActual('../lib/time-tracking/reapplyRounding')
  return { ...actual, getStaffQueue: jest.fn(() => ({ enqueue })) }
})

import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import pl from '../i18n/pl.json'
import commands from '../cli'
import {
  BUILT_IN_RECALCULATION_ID,
  emptyRecalculationSummary,
  registerTimeTrackingRecalculation,
} from '../lib/time-tracking/recalculations'

const recalculate = commands.find((command) => command.command === 'timesheets:recalculate')!
const tenantId = '11111111-1111-4111-8111-111111111111'

describe('mercato staff timesheets:recalculate', () => {
  beforeEach(() => {
    progressEnabled = true
    enqueue.mockClear()
    createJob.mockClear()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('keeps repeated and comma-separated hooks in order, without duplicates', async () => {
    const id = 'staff.time_tracking.recalculation.extra'
    const unregister = registerTimeTrackingRecalculation({
      id, labelKey: 'staff.extra', run: async () => emptyRecalculationSummary(),
    })
    try {
      await recalculate.run(['--tenant', tenantId, '--hook', id, '--hook=' + BUILT_IN_RECALCULATION_ID + ',' + id])
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ hookIds: [id, BUILT_IN_RECALCULATION_ID] }))
    } finally {
      unregister()
    }
  })

  it.each([
    ['--tenant', 'invalid'],
    ['--tenant', tenantId, '--org', 'invalid'],
    ['--tenant', tenantId, '--org'],
    ['--tenant', tenantId, '--hook'],
  ])('does not enqueue invalid options %s %s %s %s', async (...args) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('CLI aborted') })
    await expect(recalculate.run(args)).rejects.toThrow('CLI aborted')
    expect(createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('prints the localized missing hook error and stops before enqueueing', async () => {
    jest.mocked(resolveTranslations).mockResolvedValueOnce({
      locale: 'pl', dict: pl, t: createTranslator(pl), translate: createFallbackTranslator(pl),
    })
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('CLI aborted') })
    await expect(recalculate.run(['--tenant', tenantId, '--hook', '--org', tenantId])).rejects.toThrow('CLI aborted')
    expect(error).toHaveBeenCalledWith(pl['staff.time_tracking.recalculate.missingHookId'])
    expect(exit).toHaveBeenCalledWith(1)
    expect(createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('enqueues the recalculation under a progress job', async () => {
    await recalculate.run(['--tenant', tenantId])

    expect(createJob).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ progressJobId: 'progress-job-1', scope: { tenantId, organizationIds: null, userId: null } }),
    )
  })

  it('enqueues the recalculation without a progress job when the progress module is disabled', async () => {
    progressEnabled = false

    await recalculate.run(['--tenant', tenantId])

    expect(createJob).not.toHaveBeenCalled()
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ progressJobId: null, scope: { tenantId, organizationIds: null, userId: null } }),
    )
  })
})
