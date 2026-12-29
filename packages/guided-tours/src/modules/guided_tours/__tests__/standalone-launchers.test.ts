/**
 * @jest-environment jsdom
 */
import { urlWithoutTourParam } from '../runtime/standalone/launchers'

describe('urlWithoutTourParam', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('strips the tour query param and basePath so Next router.replace does not double-prefix', () => {
    process.env.NEXT_PUBLIC_OM_BASE_PATH = '/app'
    window.history.replaceState(null, '', '/app/backend/users?tour=demo&tab=active#top')
    expect(urlWithoutTourParam(window)).toBe('/backend/users?tab=active#top')
  })

  it('leaves paths untouched when no basePath is configured', () => {
    delete process.env.NEXT_PUBLIC_OM_BASE_PATH
    delete process.env.OM_BASE_PATH
    window.history.replaceState(null, '', '/backend/users?tour=demo')
    expect(urlWithoutTourParam(window)).toBe('/backend/users')
  })
})
