import * as React from 'react'
import { act, render } from '@testing-library/react'
import { apiFetch } from '../../utils/api'
import { PageAccessProvider, usePageAccessContext, type PageAccessContextValue } from '../PageAccessContext'

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002'

describe('PageAccessProvider', () => {
  const originalFetch = (globalThis as { fetch?: typeof fetch }).fetch
  let fetchMock: jest.Mock

  beforeEach(() => {
    fetchMock = jest.fn(async () => new Response('{}', { status: 200 }))
    ;(globalThis as { fetch?: jest.Mock }).fetch = fetchMock
  })

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
  })

  function lastEffectiveOrganizationHeader(): string | null {
    const init = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1] as RequestInit | undefined
    return new Headers(init?.headers).get('x-om-effective-organization')
  }

  test('sends the effective organization header while mounted', async () => {
    const value: PageAccessContextValue = { effectiveOrganizationId: ORGANIZATION_ID, requiredFeatures: ['example.view'] }
    let seen: PageAccessContextValue | null = null
    function Probe() {
      seen = usePageAccessContext()
      return null
    }
    const view = render(<PageAccessProvider value={value}><Probe /></PageAccessProvider>)

    expect(seen).toEqual(value)
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBe(ORGANIZATION_ID)

    view.unmount()
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBeNull()
  })

  test('sends nothing without an effective organization', async () => {
    render(<PageAccessProvider value={{ effectiveOrganizationId: null, requiredFeatures: [] }} />)
    await apiFetch('/api/test')
    expect(lastEffectiveOrganizationHeader()).toBeNull()
  })

  test('publishes the page value to consumers outside the provider until unmount', () => {
    const value: PageAccessContextValue = {
      effectiveOrganizationId: ORGANIZATION_ID,
      requiredFeatures: ['example.view'],
      adjusted: true,
    }
    let outside: PageAccessContextValue | null = null
    function HeaderProbe() {
      outside = usePageAccessContext()
      return null
    }
    const header = render(<HeaderProbe />)
    expect(outside).toBeNull()
    let page: ReturnType<typeof render> | null = null
    act(() => {
      page = render(<PageAccessProvider value={value} />)
    })
    expect(outside).toEqual(value)
    act(() => {
      page?.unmount()
    })
    expect(outside).toBeNull()
    header.unmount()
  })

  test('keeps the context value stable across renders with equal features', () => {
    const seen: Array<PageAccessContextValue | null> = []
    function Probe() {
      seen.push(usePageAccessContext())
      return null
    }
    const view = render(<PageAccessProvider value={{ effectiveOrganizationId: null, requiredFeatures: ['a.view'] }}><Probe /></PageAccessProvider>)
    view.rerender(<PageAccessProvider value={{ effectiveOrganizationId: null, requiredFeatures: ['a.view'] }}><Probe /></PageAccessProvider>)
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen[seen.length - 1]).toBe(seen[0])
    view.unmount()
  })

  test('publishes the page title and title key, and omits them when absent', () => {
    const value: PageAccessContextValue = {
      effectiveOrganizationId: null,
      requiredFeatures: ['example.view'],
      pageTitle: 'Example',
      pageTitleKey: 'example.page.title',
    }
    let seen: PageAccessContextValue | null = null
    function Probe() {
      seen = usePageAccessContext()
      return null
    }
    const view = render(<PageAccessProvider value={value}><Probe /></PageAccessProvider>)
    expect(seen).toEqual(value)
    view.rerender(<PageAccessProvider value={{ effectiveOrganizationId: null, requiredFeatures: ['example.view'] }}><Probe /></PageAccessProvider>)
    expect(seen).toEqual({ effectiveOrganizationId: null, requiredFeatures: ['example.view'] })
    view.unmount()
  })
})
