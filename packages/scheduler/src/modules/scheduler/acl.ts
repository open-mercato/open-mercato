/**
 * Feature flags for the scheduler module
 */
export const features = [
  { id: 'scheduler.jobs.view', title: 'View schedules', module: 'scheduler' },
  {
    id: 'scheduler.jobs.manage',
    title: 'Manage schedules',
    module: 'scheduler',
    dependsOn: ['scheduler.jobs.view'],
  },
  {
    id: 'scheduler.jobs.trigger',
    title: 'Trigger schedules',
    module: 'scheduler',
    dependsOn: ['scheduler.jobs.view'],
  },
]

export default features
