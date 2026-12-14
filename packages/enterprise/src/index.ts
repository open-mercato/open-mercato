export * from './lib/data-exit-subject-contract'

export const enterprisePackage = {
  id: 'enterprise',
  description: 'Optional enterprise overlays and modules for Open Mercato.',
  modules: ['security', 'sso', 'record_locks', 'agent_orchestrator', 'backups', 'data_exit', 'encryption_keys', 'privacy'],
} as const

export default enterprisePackage
