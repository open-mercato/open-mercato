export const features = [
  { id: 'backups.view', title: 'View backup status and history', module: 'backups' },
  { id: 'backups.manage', title: 'Run, verify, resume, and delete backups', module: 'backups', dependsOn: ['backups.view'] },
  { id: 'backups.schedule', title: 'Manage backup schedules', module: 'backups', dependsOn: ['backups.view'] },
]

export default features
