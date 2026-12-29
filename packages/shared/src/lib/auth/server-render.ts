import { cache } from 'react'
import type { AppContainer } from '../di/container'
import { resolveAuthFromCookiesDetailed, type AuthContext } from './server'

type RenderAuthResolution = Awaited<ReturnType<typeof resolveAuthFromCookiesDetailed>>
type RenderAuthState = { pending?: Promise<RenderAuthResolution> }

const renderAuthState = cache((): RenderAuthState => ({}))

function readStaffAuth(state: RenderAuthState, container?: AppContainer): Promise<RenderAuthResolution> {
  return state.pending ??= resolveAuthFromCookiesDetailed(container).then(
    (resolution) => {
      if (resolution.status === 'error') state.pending = undefined
      return resolution
    },
    (error: unknown) => {
      state.pending = undefined
      throw error
    },
  )
}

/**
 * Reuse verified staff auth across components in the same React server render.
 * Outside a server render React does not retain the state.
 */
export async function getStaffAuthForServerRender(container?: AppContainer): Promise<AuthContext> {
  const state = renderAuthState()
  const sharedRead = state.pending !== undefined
  let resolution = await readStaffAuth(state, container)
  if (sharedRead && resolution.status === 'error') resolution = await readStaffAuth(state, container)
  return resolution.auth ? structuredClone(resolution.auth) : null
}
