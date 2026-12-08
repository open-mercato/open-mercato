import { cache } from 'react'
import { resolveAuthFromCookiesDetailed, type AuthContext } from './server'

const renderAuthState = cache((): { pending?: Promise<AuthContext> } => ({}))

/**
 * Reuse verified staff auth across components in the same React server render.
 * Outside a server render React does not retain the state.
 */
export async function getStaffAuthForServerRender(): Promise<AuthContext> {
  const state = renderAuthState()
  const auth = await (state.pending ??= resolveAuthFromCookiesDetailed().then(
    ({ auth, status }) => {
      if (status === 'error') state.pending = undefined
      return auth
    },
    (error: unknown) => {
      state.pending = undefined
      throw error
    },
  ))
  return auth ? structuredClone(auth) : null
}
