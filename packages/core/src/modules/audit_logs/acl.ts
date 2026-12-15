export const features = [
  { id: 'audit_logs.view_self', title: 'View own audit logs', module: 'audit_logs' },
  { id: 'audit_logs.view_tenant', title: 'View tenant audit logs', module: 'audit_logs', dependsOn: ['audit_logs.view_self'] },
  { id: 'audit_logs.undo_self', title: 'Undo own actions', module: 'audit_logs', dependsOn: ['audit_logs.view_self'] },
  {
    id: 'audit_logs.undo_tenant',
    title: 'Undo tenant actions',
    module: 'audit_logs',
    dependsOn: ['audit_logs.view_tenant', 'audit_logs.undo_self'],
  },
  { id: 'audit_logs.redo_self', title: 'Redo own actions', module: 'audit_logs', dependsOn: ['audit_logs.view_self'] },
  {
    id: 'audit_logs.redo_tenant',
    title: 'Redo tenant actions',
    module: 'audit_logs',
    dependsOn: ['audit_logs.view_tenant', 'audit_logs.redo_self'],
  },
]

export default features
