/** @jest-environment node */

import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { FeatureToggle, FeatureToggleOverride } from '../../../data/entities'
import '../../../commands/overrides'
import { PUT } from '../route'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const TOGGLE_ID = '123e4567-e89b-12d3-a456-426614174090'
const WINNER_ID = '123e4567-e89b-12d3-a456-426614174099'
const CREATED_ID = '123e4567-e89b-12d3-a456-426614174098'
const WINNER_VERSION = '2026-12-05T10:00:00.000Z'
const CREATED_VERSION = '2026-12-05T11:00:00.000Z'
const UPDATED_VERSION = '2026-12-05T12:00:00.000Z'
const UNIQUE_CONSTRAINT = 'feature_toggle_overrides_toggle_tenant_unique'

type OverrideRow = {
  id: string
  toggle: { id: string; identifier: string }
  tenantId: string
  value: unknown
  updatedAt: Date
}

const toggle = { id: TOGGLE_ID, identifier: 'checkout.beta', type: 'string' }

const state: {
  committed: OverrideRow | null
  pending: OverrideRow | null
  overrideReads: number
  beforeOverrideRead: ((readIndex: number) => void) | null
  beforeFlush: (() => void) | null
  uniqueConstraint: string
} = {
  committed: null,
  pending: null,
  overrideReads: 0,
  beforeOverrideRead: null,
  beforeFlush: null,
  uniqueConstraint: UNIQUE_CONSTRAINT,
}

const mockNativeDelete = jest.fn(async () => {
  state.committed = null
  return 1
})
const mockInvalidate = jest.fn(async () => {})

function winnerRow(): OverrideRow {
  return { id: WINNER_ID, toggle, tenantId: TENANT_ID, value: 'winner', updatedAt: new Date(WINNER_VERSION) }
}

function uniqueViolation(constraint: string): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint,
  })
}

const mockEm = {
  async transactional<Result>(work: (manager: unknown) => Promise<Result>) {
    const result = await work(this)
    await this.flush()
    return result
  },
  findOne: jest.fn(async (entity: unknown) => {
    if (entity === FeatureToggle) return toggle
    if (entity !== FeatureToggleOverride) return null
    state.overrideReads += 1
    state.beforeOverrideRead?.(state.overrideReads)
    return state.committed
  }),
  create: jest.fn((_entity: unknown, data: { toggle: unknown; tenantId: string; value: unknown }) => {
    const row: OverrideRow = {
      id: CREATED_ID,
      toggle,
      tenantId: data.tenantId,
      value: data.value,
      updatedAt: new Date(CREATED_VERSION),
    }
    state.pending = row
    return row
  }),
  flush: jest.fn(async () => {
    state.beforeFlush?.()
    if (state.pending) {
      const pending = state.pending
      state.pending = null
      if (state.committed) throw uniqueViolation(state.uniqueConstraint)
      state.committed = pending
      return
    }
    if (state.committed) state.committed.updatedAt = new Date(UPDATED_VERSION)
  }),
  nativeDelete: mockNativeDelete,
  fork: jest.fn(() => ({ findOne: jest.fn(async () => state.committed) })),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'featureTogglesService') return { invalidateIsEnabledCacheByKey: mockInvalidate }
    if (token === 'commandBus') {
      return {
        execute: async (commandId: string, options: { input: unknown; ctx: CommandRuntimeContext }) => {
          const handler = commandRegistry.get(commandId)
          if (!handler) throw new Error(`[internal] command ${commandId} not registered`)
          const result = await handler.execute(options.input, options.ctx)
          return { result, logEntry: null }
        },
      }
    }
    if (token === 'rbacService') {
      return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
    }
    return null
  }),
}

jest.mock('../../../lib/utils', () => ({
  buildContext: jest.fn(async (req: Request) => ({
    ctx: { container: mockContainer, auth: { sub: 'u1', tenantId: TENANT_ID }, request: req },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: jest.fn(async () => ({ scope: { tenantId: TENANT_ID } })),
}))

jest.mock('../../../lib/queries', () => ({ getOverrides: jest.fn() }))

function putRequest(version: string | null, isOverride = true) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (version) headers[OPTIMISTIC_LOCK_HEADER_NAME] = version
  return new Request('http://localhost/api/feature_toggles/overrides', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ toggleId: TOGGLE_ID, isOverride, overrideValue: 'mine' }),
  })
}

function commitWinnerAfterRouteRead() {
  state.beforeOverrideRead = (readIndex) => {
    if (readIndex === 2 && !state.committed) state.committed = winnerRow()
  }
}

function commitWinnerBeforeFlush() {
  state.beforeFlush = () => {
    if (!state.committed) state.committed = winnerRow()
  }
}

describe('feature_toggles overrides — reserved not-yet-saved version', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    state.committed = null
    state.pending = null
    state.overrideReads = 0
    state.beforeOverrideRead = null
    state.beforeFlush = null
    state.uniqueConstraint = UNIQUE_CONSTRAINT
  })

  it('creates the override when no row exists and returns its version', async () => {
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, overrideToggleId: CREATED_ID, updatedAt: CREATED_VERSION })
    expect(state.committed?.value).toBe('mine')
  })

  it('answers 409 with the real version when the row already exists', async () => {
    state.committed = winnerRow()
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: WINNER_VERSION,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
    expect(state.committed?.value).toBe('winner')
  })

  it('answers 409 when a competing insert commits after the route saw no row', async () => {
    commitWinnerAfterRouteRead()
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'optimistic_lock_conflict', currentUpdatedAt: WINNER_VERSION })
    expect(state.committed).toMatchObject({ id: WINNER_ID, value: 'winner' })
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('maps an overlapping insert (unique violation) to the standard 409 with the winner version and emits om.crud.conflict', async () => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      recordMetric: (point) => {
        points.push(point)
      },
      reportError: () => {},
      shutdown: async () => {},
    })
    try {
      commitWinnerBeforeFlush()
      const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: WINNER_VERSION,
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      })
      expect(state.committed).toMatchObject({ id: WINNER_ID, value: 'winner' })
      expect(points).toEqual([
        {
          kind: 'counter',
          name: 'om.crud.conflict',
          value: 1,
          unit: '{conflict}',
          labels: {
            kind: 'optimistic_lock',
            path: 'command',
            'resource.kind': 'feature_toggles.feature_toggle_override',
          },
        },
      ])
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('does not map a violation of another constraint', async () => {
    commitWinnerBeforeFlush()
    state.uniqueConstraint = 'some_other_unique'
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    expect(res.status).toBe(500)
  })

  it('keeps the legacy response for an overlapping header-less insert', async () => {
    commitWinnerBeforeFlush()
    const res = await PUT(putRequest(null))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to update override' })
  })

  it('keeps last-write-wins for a header-less save over an existing row', async () => {
    state.committed = winnerRow()
    const res = await PUT(putRequest(null))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, overrideToggleId: WINNER_ID, updatedAt: UPDATED_VERSION })
    expect(state.committed?.value).toBe('mine')
  })

  it('treats a reserved-version removal of a missing row as a no-op', async () => {
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION, false))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, overrideToggleId: null, updatedAt: null })
    expect(mockNativeDelete).not.toHaveBeenCalled()
  })

  it('does not make the winner replayable when it commits after a no-op removal', async () => {
    const handler = commandRegistry.get('feature_toggles.overrides.changeState')
    if (!handler?.prepare || !handler.buildLog) throw new Error('[internal] Missing override command hooks')
    const input = { toggleId: TOGGLE_ID, tenantId: TENANT_ID, isOverride: false }
    const ctx = {
      container: mockContainer,
      auth: { sub: 'u1', tenantId: TENANT_ID },
      request: putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION, false),
    } as unknown as CommandRuntimeContext
    const snapshots = await handler.prepare(input, ctx)
    const result = await handler.execute(input, ctx)

    state.committed = winnerRow()
    const log = await handler.buildLog({ snapshots: snapshots ?? {}, result, input, ctx })

    expect(log).toEqual({ replayable: false, tenantId: TENANT_ID })
    expect(mockEm.fork).not.toHaveBeenCalled()
    expect(state.committed).toMatchObject({ id: WINNER_ID, value: 'winner' })
  })

  it('keeps a competing insert when a reserved-version removal saw no row in the route', async () => {
    commitWinnerAfterRouteRead()
    const res = await PUT(putRequest(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION, false))
    expect(res.status).toBe(409)
    expect(mockNativeDelete).not.toHaveBeenCalled()
    expect(state.committed).toMatchObject({ id: WINNER_ID, value: 'winner' })
  })

  it('removes an existing row when the real version matches', async () => {
    state.committed = winnerRow()
    const res = await PUT(putRequest(WINNER_VERSION, false))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, overrideToggleId: null, updatedAt: null })
    expect(mockNativeDelete).toHaveBeenCalledTimes(1)
  })
})
