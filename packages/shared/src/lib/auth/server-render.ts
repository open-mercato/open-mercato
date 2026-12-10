import { cache } from 'react'
import { resolveAuthFromCookiesDetailed, type AuthContext } from './server'

type RenderAuthResolution = Awaited<ReturnType<typeof resolveAuthFromCookiesDetailed>>
type RenderAuthState = { pending?: Promise<RenderAuthResolution> }

const renderAuthState = cache((): RenderAuthState => ({}))

function readStaffAuth(state: RenderAuthState): Promise<RenderAuthResolution> {
  return state.pending ??= resolveAuthFromCookiesDetailed().then(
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
export async function getStaffAuthForServerRender(): Promise<AuthContext> {
  const state = renderAuthState()
  const sharedRead = state.pending !== undefined
  let resolution = await readStaffAuth(state)
  if (sharedRead && resolution.status === 'error') resolution = await readStaffAuth(state)
  return resolution.auth ? structuredClone(resolution.auth) : null
}
