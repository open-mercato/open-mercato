import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, type AwilixContainer } from 'awilix'
import { reportAiAssistantError } from './report-ai-assistant-error'

// Both container paths isolate each MCP request's identity map and event handlers from concurrent requests.
export function createMcpRequestScope(root: AwilixContainer) {
  if (typeof root.createScope !== 'function') {
    let em: EntityManager | undefined
    return Object.create(root, {
      dispose: { value: async () => { em?.clear?.() } },
      resolve: { value: (name: string) => {
        if (name !== 'em') return root.resolve(name)
        if (!em) {
          const source = root.resolve<EntityManager>('em')
          em = source?.fork?.({ clear: true, freshEventManager: true }) ?? source
        }
        return em
      } },
    }) as AwilixContainer
  }
  const scope = root.createScope()
  try {
    const em = root.resolve<EntityManager>('em').fork({ clear: true, freshEventManager: true })
    scope.register({ em: asValue(em) })
    return scope
  } catch (error) {
    void scope.dispose().catch(disposeError => reportAiAssistantError(disposeError, 'ai_assistant.mcp_scope_dispose_failed'))
    throw error
  }
}

export function acceptsMcpRequest(request: IncomingMessage, bindHost?: string) {
  const { host, origin } = request.headers
  if (!host || /[\\/?#@\s]/.test(host)) return false
  try {
    const target = new URL('http://' + host)
    const allowed = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal', 'mcp'])
    if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') allowed.add(bindHost.toLowerCase())
    if (process.env.MCP_URL) allowed.add(new URL(process.env.MCP_URL).hostname)
    if (!allowed.has(target.hostname)) return false
    if (origin === undefined) return true
    const source = new URL(origin)
    return ['http:', 'https:'].includes(source.protocol) && source.origin === origin && source.host === host.toLowerCase()
  } catch {
    return false
  }
}

export function bindMcpRequestScope(root: AwilixContainer, response: ServerResponse) {
  const scope = createMcpRequestScope(root)
  response.once('close', () => {
    void scope.dispose().catch(error => reportAiAssistantError(error, 'ai_assistant.mcp_scope_dispose_failed'))
  })
  return scope
}
