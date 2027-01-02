import './scope-fixture'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import activitiesTasksAiTools from '../../ai-tools/activities-tasks-pack'
import { metadata as activitiesRouteMetadata } from '../../api/activities/route'
import { metadata as commentsRouteMetadata } from '../../api/comments/route'
import { metadata as interactionsRouteMetadata } from '../../api/interactions/route'
import { metadata as todosRouteMetadata } from '../../api/todos/route'

function findTool(name: string) {
  const tool = activitiesTasksAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`[internal] tool ${name} missing`)
  return tool
}

const parity: Array<{ tool: string; route: string; features: string[] }> = [
  { tool: 'customers.list_tasks', route: '/api/customers/interactions', features: interactionsRouteMetadata.GET.requireFeatures },
  { tool: 'customers.list_tasks', route: '/api/customers/todos', features: todosRouteMetadata.GET.requireFeatures },
  { tool: 'customers.list_activities', route: '/api/customers/activities', features: activitiesRouteMetadata.GET.requireFeatures },
  { tool: 'customers.list_deal_comments', route: '/api/customers/comments', features: commentsRouteMetadata.GET.requireFeatures },
]

describe('customers read AI tools require the same features as their API routes (#13948)', () => {
  it.each(parity)('$tool matches GET $route', ({ tool, features }) => {
    expect([...(findTool(tool).requiredFeatures ?? [])].sort()).toEqual([...features].sort())
  })

  it('refuses customers.list_tasks to a role that only holds customers.activities.view', () => {
    const required = findTool('customers.list_tasks').requiredFeatures ?? []
    expect(hasAllFeatures(required, ['ai_assistant.view', 'customers.activities.view'])).toBe(false)
    expect(hasAllFeatures(interactionsRouteMetadata.GET.requireFeatures, ['customers.activities.view'])).toBe(false)
  })

  it('grants customers.list_tasks through exact and wildcard interaction grants', () => {
    const required = findTool('customers.list_tasks').requiredFeatures ?? []
    expect(hasAllFeatures(required, ['customers.interactions.view'])).toBe(true)
    expect(hasAllFeatures(required, ['customers.*'])).toBe(true)
    expect(hasAllFeatures(required, ['*'])).toBe(true)
  })
})
