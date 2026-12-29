/**
 * @jest-environment jsdom
 */
import type { GuidedTourListItem } from '../data/validators'
import {
  GUIDED_TOUR_START_EVENT,
  installStandaloneLaunchers,
  resetGuidedTourAutoStartForTests,
  startGuidedTour,
  urlWithoutTourParam,
  type LauncherOptions,
} from '../runtime/standalone/launchers'

function tour(id: string, overrides: Partial<GuidedTourListItem> = {}): GuidedTourListItem {
  return { id, version: 1, titleKey: `${id}.title`, autoStart: false, stepCount: 1, steps: [], state: null, ...overrides }
}

async function flush() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}

describe('standalone launchers', () => {
  let tours: GuidedTourListItem[]
  let options: LauncherOptions & { start: jest.Mock; replace: jest.Mock; loadTours: jest.Mock }
  const cleanups: Array<() => void> = []

  function install() {
    cleanups.push(installStandaloneLaunchers(options))
  }

  beforeEach(() => {
    resetGuidedTourAutoStartForTests()
    window.history.replaceState(null, '', '/backend/definitions')
    tours = [
      tour('workflows.first-run'),
      tour('customers.intro', { autoStart: true }),
      tour('planner.intro', { autoStart: true }),
    ]
    options = {
      win: window,
      loadTours: jest.fn(async () => tours),
      start: jest.fn(),
      isRunning: () => false,
      replace: jest.fn(),
      onError: jest.fn(),
    }
  })

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it('starts an eligible tour from ?tour and strips only that param', async () => {
    window.history.replaceState(null, '', '/backend/definitions?tour=workflows.first-run&page=2#top')
    install()
    await flush()
    expect(options.replace).toHaveBeenCalledWith('/backend/definitions?page=2#top')
    expect(options.start).toHaveBeenCalledTimes(1)
    expect(options.start.mock.calls[0][0].id).toBe('workflows.first-run')
  })

  it('strips ?tour but starts nothing when the tour is not eligible', async () => {
    window.history.replaceState(null, '', '/backend/definitions?tour=unknown.tour')
    install()
    await flush()
    expect(options.replace).toHaveBeenCalledWith('/backend/definitions')
    expect(options.start).not.toHaveBeenCalled()
  })

  it('auto-starts the first eligible autoStart tour without state, once per page load', async () => {
    tours[1] = tour('customers.intro', {
      autoStart: true,
      state: {
        tourId: 'customers.intro',
        tourVersion: 1,
        status: 'dismissed',
        stepKey: null,
        startedAt: null,
        completedAt: null,
        dismissedAt: null,
        updatedAt: 'x',
      },
    })
    install()
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
    expect(options.start.mock.calls[0][0].id).toBe('planner.intro')
    for (const cleanup of cleanups.splice(0)) cleanup()
    install()
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
  })

  it('resumes the most recently updated in-progress tour on page load before auto-start', async () => {
    const inProgress = (tourId: string, updatedAt: string) => ({
      tourId,
      tourVersion: 1,
      status: 'in_progress' as const,
      stepKey: 'step-2',
      startedAt: null,
      completedAt: null,
      dismissedAt: null,
      updatedAt,
    })
    tours[0] = tour('workflows.first-run', { state: inProgress('workflows.first-run', '2026-12-10T10:00:00.000Z') })
    tours.push(tour('sales.intro', { state: inProgress('sales.intro', '2026-12-10T11:00:00.000Z') }))
    install()
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
    expect(options.start.mock.calls[0][0].id).toBe('sales.intro')
    expect(options.start.mock.calls[0][1]).toBeUndefined()
  })

  it('resumes on page load only when the saved step route matches the current page', async () => {
    const steps: GuidedTourListItem['steps'] = [
      { key: 'step-1', anchor: 'a.one', route: '/backend/definitions', titleKey: 't1', advanceOn: { type: 'next' } },
      { key: 'step-2', anchor: 'a.two', route: '/backend/definitions/:id', titleKey: 't2', advanceOn: { type: 'next' } },
    ]
    const state = {
      tourId: 'workflows.first-run',
      tourVersion: 1,
      status: 'in_progress' as const,
      stepKey: 'step-2',
      startedAt: null,
      completedAt: null,
      dismissedAt: null,
      updatedAt: '2026-12-10T10:00:00.000Z',
    }
    tours[0] = tour('workflows.first-run', { steps, state })
    install()
    await flush()
    expect(options.start).not.toHaveBeenCalled()

    for (const cleanup of cleanups.splice(0)) cleanup()
    resetGuidedTourAutoStartForTests()
    window.history.replaceState(null, '', '/backend/definitions/wd-1')
    install()
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
    expect(options.start.mock.calls[0][0].id).toBe('workflows.first-run')
  })

  it('does not auto-start while a tour is already running', async () => {
    options.isRunning = () => true
    install()
    await flush()
    expect(options.start).not.toHaveBeenCalled()
  })

  it('starts a tour from the start CustomEvent and stops listening after cleanup', async () => {
    options.loadTours.mockResolvedValue([tour('workflows.first-run')])
    install()
    await flush()
    options.start.mockClear()
    startGuidedTour('workflows.first-run', { restart: true })
    await flush()
    expect(options.start).toHaveBeenCalledWith(expect.objectContaining({ id: 'workflows.first-run' }), { restart: true })
    window.dispatchEvent(new CustomEvent(GUIDED_TOUR_START_EVENT, { detail: { nope: true } }))
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
    for (const cleanup of cleanups.splice(0)) cleanup()
    startGuidedTour('workflows.first-run')
    await flush()
    expect(options.start).toHaveBeenCalledTimes(1)
  })
})

describe('urlWithoutTourParam', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('strips the tour query param and basePath so Next router.replace does not double-prefix', () => {
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    window.history.replaceState(null, '', '/app/backend/users?tour=demo&page=2#top')
    expect(urlWithoutTourParam(window)).toBe('/backend/users?page=2#top')
  })

  it('leaves paths untouched when no basePath is configured', () => {
    delete process.env.NEXT_PUBLIC_OM_BASE_PATH
    delete process.env.OM_BASE_PATH
    window.history.replaceState(null, '', '/backend/users?tour=demo')
    expect(urlWithoutTourParam(window)).toBe('/backend/users')
  })
})
