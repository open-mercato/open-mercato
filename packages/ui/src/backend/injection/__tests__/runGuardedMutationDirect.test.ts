/** @jest-environment jsdom */

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { surfaceRecordConflict } from '../../conflicts'
import { runGuardedMutationDirect } from '../useGuardedMutation'
import { BACKEND_MUTATION_ERROR_EVENT, type BackendMutationErrorEventDetail } from '../mutationEvents'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))
jest.mock('../../conflicts', () => ({ surfaceRecordConflict: jest.fn() }))

const mockLoad = jest.fn()
const mockApiCall = jest.fn()

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  loadConfiguredMutationWidgetsForSpot: (spot: string) => mockLoad(spot),
}))
jest.mock('../InjectionSpot', () => ({ useInjectionSpotEvents: jest.fn() }))
jest.mock('../../utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

const operation = jest.fn(async () => 'saved')
const save = () => runGuardedMutationDirect({ contextId: 'notes', context: {}, operation })
const handlers = () => ({ onBeforeSave: jest.fn(), onAfterSave: jest.fn() })

beforeEach(() => {
  jest.clearAllMocks()
})

it('rejects loader failures and retries with a successfully loaded empty registry', async () => {
  const error = new Error('registry unavailable')
  mockLoad.mockRejectedValueOnce(error).mockResolvedValueOnce([])
  const events: BackendMutationErrorEventDetail[] = []
  window.addEventListener(BACKEND_MUTATION_ERROR_EVENT, (event) => {
    events.push((event as CustomEvent<BackendMutationErrorEventDetail>).detail)
  }, { once: true })
  await expect(save()).rejects.toBe(error)
  expect(operation).not.toHaveBeenCalled()
  expect(events[0]).toMatchObject({ contextId: 'notes', error })
  await expect(events[0].retryMutation?.()).resolves.toBe(true)
  expect(operation).toHaveBeenCalledTimes(1)
  expect(mockApiCall).not.toHaveBeenCalled()
})

it.each([
  { granted: ['sales.*'], calls: 0 },
  { granted: ['customers.*'], calls: 1 },
])('waits for $granted and filters both hooks', async ({ granted, calls }) => {
  const gated = handlers()
  const common = handlers()
  mockLoad.mockResolvedValueOnce([
    { metadata: { id: 'notes', features: ['customers.write'] }, moduleId: 'customers', eventHandlers: gated },
    { metadata: { id: 'common' }, moduleId: 'common', eventHandlers: common },
  ])
  let resolveGrants!: () => void
  mockApiCall.mockReturnValueOnce(new Promise((resolve) => {
    resolveGrants = () => resolve({ ok: true, result: { granted } })
  }))
  const pending = save()
  await Promise.resolve()
  expect(mockApiCall).toHaveBeenCalledWith('/api/auth/feature-check', expect.objectContaining({
    body: JSON.stringify({ features: ['customers.write'] }),
  }))
  expect(common.onBeforeSave).not.toHaveBeenCalled()
  expect(gated.onBeforeSave).not.toHaveBeenCalled()
  expect(operation).not.toHaveBeenCalled()
  resolveGrants()
  await expect(pending).resolves.toBe('saved')
  expect(common.onBeforeSave).toHaveBeenCalledTimes(1)
  expect(common.onAfterSave).toHaveBeenCalledTimes(1)
  expect(gated.onBeforeSave).toHaveBeenCalledTimes(calls)
  expect(gated.onAfterSave).toHaveBeenCalledTimes(calls)
})

it.each([{ ok: false }, { ok: true, result: { granted: [null] } }])('blocks writes when grants are unavailable or invalid', async (response) => {
  const gated = handlers()
  mockLoad.mockResolvedValueOnce([{ metadata: { features: ['customers.write'] }, eventHandlers: gated }])
  mockApiCall.mockResolvedValueOnce(response)
  await expect(save()).rejects.toThrow()
  expect(operation).not.toHaveBeenCalled()
  expect(gated.onBeforeSave).not.toHaveBeenCalled()
  expect(gated.onAfterSave).not.toHaveBeenCalled()
})

it('uses the caller locale when grants cannot be loaded', async () => {
  mockLoad.mockResolvedValueOnce([{ metadata: { features: ['customers.write'] } }])
  mockApiCall.mockResolvedValueOnce({ ok: false })
  const translator = jest.fn((key: string) => key === 'ui.forms.flash.saveBlocked' ? 'Popraw błędy przed zapisaniem.' : key)

  await expect(runGuardedMutationDirect({ contextId: 'notes', context: {}, operation, translator }))
    .rejects.toThrow('Popraw błędy przed zapisaniem.')
  expect(operation).not.toHaveBeenCalled()
})

it('reports a conflict display failure without replacing the original save error', async () => {
  const saveError = new Error('save failed')
  const displayError = new Error('display failed')
  mockLoad.mockRejectedValueOnce(saveError)
  jest.mocked(surfaceRecordConflict).mockImplementationOnce(() => { throw displayError })

  await expect(save()).rejects.toBe(saveError)
  expect(reportTelemetryError).toHaveBeenCalledWith(displayError, { module: 'ui', code: 'ui.mutation_conflict_dispatch_failed' })
  expect(operation).not.toHaveBeenCalled()
})

it('reports an after-save failure while keeping the committed write successful', async () => {
  const error = new Error('after save failed')
  mockLoad.mockResolvedValueOnce([{
    metadata: { id: 'notes' },
    moduleId: 'customers',
    eventHandlers: { onAfterSave: jest.fn().mockRejectedValueOnce(error) },
  }])

  await expect(save()).resolves.toBe('saved')
  expect(operation).toHaveBeenCalledTimes(1)
  expect(reportTelemetryError).toHaveBeenCalledWith(error, { module: 'ui', code: 'ui.mutation_after_save_failed' })
})

it('blocks a rejected before-save handler and exposes a retry', async () => {
  const error = new Error('Guard failed')
  const onBeforeSave = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
  mockLoad.mockResolvedValue([{ moduleId: 'customers', metadata: { id: 'guard' }, eventHandlers: { onBeforeSave } }])
  const events: BackendMutationErrorEventDetail[] = []
  window.addEventListener(BACKEND_MUTATION_ERROR_EVENT, (event) => {
    events.push((event as CustomEvent<BackendMutationErrorEventDetail>).detail)
  }, { once: true })
  await expect(save()).rejects.toBe(error)
  expect(operation).not.toHaveBeenCalled()
  expect(events[0]).toMatchObject({ contextId: 'notes', error })
  await expect(events[0].retryMutation?.()).resolves.toBe(true)
  expect(operation).toHaveBeenCalledTimes(1)
})
