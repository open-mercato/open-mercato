import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'events',
  optionalRequires: ['workflows'],
  title: 'Events',
  description: 'Event bus and subscriber dispatch',
}
