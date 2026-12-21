import type { Page } from '@playwright/test'
import { addCustomLine } from '../salesUi'

jest.mock('../api', () => ({ apiRequest: jest.fn(), getAuthToken: jest.fn() }))
jest.mock('@playwright/test', () => ({
  expect: (locator: {
    waitFor: (options: { state: string; timeout: number }) => Promise<void>
    isEnabled: () => Promise<boolean>
    inputValue: () => Promise<string>
  }) => ({
    toBeVisible: ({ timeout = 15_000 }: { timeout?: number } = {}) => locator.waitFor({ state: 'visible', timeout }),
    toBeHidden: ({ timeout }: { timeout: number }) => locator.waitFor({ state: 'hidden', timeout }),
    toBeEnabled: async () => {
      if (!(await locator.isEnabled())) throw new Error('[internal] Button is disabled')
    },
    toHaveValue: async (value: string) => {
      expect(await locator.inputValue()).toBe(value)
    },
  }),
}))

type LocatorKind = 'items' | 'open' | 'dialog' | 'form' | 'custom' | 'loading' | 'input' | 'submit' | 'row'
type TestLocator = {
  first: () => TestLocator
  isVisible: () => Promise<boolean>
  isEnabled: () => Promise<boolean>
  fill: (value: string) => Promise<void>
  inputValue: () => Promise<string>
  locator: (selector: string) => TestLocator
  page: () => { waitForTimeout: (ms: number) => Promise<void> }
  scrollIntoViewIfNeeded: () => Promise<void>
  click: () => Promise<void>
  waitFor: (options: { state: string; timeout: number }) => Promise<void>
  getByRole: (role: string, options: { name: string | RegExp }) => TestLocator
  getByText: (pattern: RegExp) => TestLocator
  getByLabel: (label: string, options?: { exact?: boolean }) => TestLocator
}

function delayedLinePage(saveDelay: number | null, loading = false) {
  const state = { loading, formBusy: false, dialogOpen: false, pending: false, rowVisible: false, submissions: 0, customSelected: false }
  const locator = (kind: LocatorKind): TestLocator => {
    let value = ''
    const visible = () => {
      if (kind === 'form') return state.dialogOpen && !state.formBusy
      if (kind === 'loading') return state.loading
      if (kind === 'dialog') return state.dialogOpen
      if (kind === 'row') return state.rowVisible
      return true
    }
    const target = {
      first: () => target,
      isVisible: async () => visible(),
      isEnabled: async () => kind !== 'submit' || !state.pending,
      fill: async (next: string) => { value = next },
      inputValue: async () => value,
      locator: (selector: string) => {
        expect(selector).toBe('form:not([aria-busy="true"])')
        return locator('form')
      },
      page: () => ({ waitForTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }),
      scrollIntoViewIfNeeded: async () => {},
      click: async () => {
        if (kind === 'open') state.dialogOpen = true
        if (kind === 'custom') state.customSelected = true
        if (kind !== 'submit') return
        if (state.pending) throw new Error('[internal] A successful save is already pending')
        state.submissions += 1
        state.pending = true
        if (saveDelay !== null) {
          setTimeout(() => {
            state.dialogOpen = false
            state.rowVisible = true
          }, saveDelay)
        }
      },
      waitFor: ({ state: expected, timeout }: { state: string; timeout: number }) => new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + timeout
        const check = () => {
          if (visible() === (expected === 'visible')) return resolve()
          if (Date.now() >= deadline) return reject(new Error(`[internal] ${kind} did not become ${expected}`))
          setTimeout(check, 10)
        }
        check()
      }),
      getByRole: (role: string, options: { name: string | RegExp }) => {
        if (role === 'textbox') return locator('input')
        return locator(options.name instanceof RegExp && options.name.test('Custom line') ? 'custom' : 'submit')
      },
      getByText: (pattern: RegExp) => {
        if (!pattern.test('Loading items…')) throw new Error('[internal] Unexpected loading message')
        return locator('loading')
      },
      getByLabel: () => locator('input'),
    }
    return target
  }
  const page = {
    getByRole: (role: string, options: { name: RegExp }) => {
      if (role === 'dialog') return locator('dialog')
      if (role === 'row') return locator('row')
      return locator(options.name.test('Items') ? 'items' : 'open')
    },
  } as unknown as Page
  return { page, state }
}

describe('addCustomLine', () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  it('waits for line fields to finish loading before submitting once without a tax class', async () => {
    const { page, state } = delayedLinePage(100, true)
    state.formBusy = true
    const outcome = addCustomLine(page, { name: 'Pending fields', quantity: 1, unitPriceGross: 60 })

    await jest.advanceTimersByTimeAsync(500)
    expect(state.customSelected).toBe(false)
    state.formBusy = false
    await jest.advanceTimersByTimeAsync(500)
    expect(state.customSelected).toBe(true)
    expect(state.submissions).toBe(0)
    state.loading = false
    await jest.runAllTimersAsync()
    await outcome

    expect(state).toMatchObject({ submissions: 1, rowVisible: true, dialogOpen: false })
  })

  it('waits for a successful save longer than three seconds without submitting again', async () => {
    const { page, state } = delayedLinePage(3_400)
    const outcome = addCustomLine(page, { name: 'Delayed line', quantity: 1, unitPriceGross: 50 })
      .then(() => null, (error: unknown) => error)

    await jest.runAllTimersAsync()

    expect(await outcome).toBeNull()
    expect(state).toMatchObject({ submissions: 1, rowVisible: true, dialogOpen: false })
  })

  it('fails a save that never completes without a duplicate submission', async () => {
    const { page, state } = delayedLinePage(null)
    const outcome = addCustomLine(page, { name: 'Stalled line', quantity: 1, unitPriceGross: 50 })
      .then(() => null, (error: unknown) => error)

    await jest.runAllTimersAsync()

    expect(await outcome).toEqual(new Error('[internal] dialog did not become hidden'))
    expect(state).toMatchObject({ submissions: 1, rowVisible: false, dialogOpen: true })
  })
})
