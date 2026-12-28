import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'availability.register-reservation-sweep-schedules',
  version: '0.12.0',
  messageKey: 'availability.upgradeActions.reservationSweepSchedules.message',
  ctaKey: 'availability.upgradeActions.reservationSweepSchedules.cta',
  successKey: 'availability.upgradeActions.reservationSweepSchedules.success',
  loadingKey: 'availability.upgradeActions.reservationSweepSchedules.loading',
  requiredModules: ['scheduler'],
  scope: 'tenant',
  async run({ container, em, tenantId, deferAfterCommit }) {
    const { AVAILABILITY_SWEEP_SCHEDULES, availabilityScheduleId, registerAvailabilitySweepSchedule } = await import(
      '../lib/scheduling'
    )
    const scheduler = container.resolve<{ exists: (scheduleId: string) => Promise<boolean> }>('schedulerService')
    const options = deferAfterCommit ? { em, afterCommit: deferAfterCommit } : undefined
    for (const schedule of AVAILABILITY_SWEEP_SCHEDULES) {
      if (await scheduler.exists(availabilityScheduleId(schedule.key, tenantId))) continue
      await registerAvailabilitySweepSchedule(container, schedule, { tenantId }, options)
    }
  },
})
