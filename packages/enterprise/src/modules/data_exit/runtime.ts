import type { ModuleRuntime } from '@open-mercato/shared/modules/runtime'
import { resolveDataExitConfig } from './lib/config'
import { reapLocalWorkspaces, reportWorkspaceError } from './lib/localWorkspace'

export const runtime: ModuleRuntime = {
  roles: ['worker'],
  async start() {
    await reapLocalWorkspaces(resolveDataExitConfig().workspaceDir).catch(reportWorkspaceError)
  },
}
