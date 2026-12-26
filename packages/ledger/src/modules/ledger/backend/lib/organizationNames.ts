import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

type OrganizationNode = { id?: unknown; name?: unknown; children?: unknown }

function collect(nodes: unknown, names: Record<string, string>): void {
  if (!Array.isArray(nodes)) return
  for (const node of nodes as OrganizationNode[]) {
    if (typeof node?.id === 'string' && typeof node.name === 'string') names[node.id] = node.name
    collect(node?.children, names)
  }
}

export async function loadOrganizationNames(): Promise<Record<string, string>> {
  const call = await apiCall<{ items?: unknown }>('/api/directory/organization-switcher')
  const names: Record<string, string> = {}
  if (call.ok) collect(call.result?.items, names)
  return names
}
