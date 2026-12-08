import { createModuleEvents } from '@open-mercato/shared/modules/events'

export const events = [
  {
    id: 'backups.run.started',
    label: 'Backup Run Started',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.run.completed',
    label: 'Backup Run Completed',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.run.failed',
    label: 'Backup Run Failed',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.run.interrupted',
    label: 'Backup Run Interrupted',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.run.deleted',
    label: 'Backup Run Deleted',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.verify.completed',
    label: 'Backup Verification Completed',
    entity: 'verify',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'backups.verify.failed',
    label: 'Backup Verification Failed',
    entity: 'verify',
    category: 'lifecycle',
    clientBroadcast: true,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'backups',
  events,
})

export const emitBackupEvent = eventsConfig.emit

export type BackupEventId = (typeof events)[number]['id']

export default eventsConfig
