/**
 * @open-mercato/scheduler
 * 
 * Database-managed scheduled jobs with admin UI
 */

export { ScheduledJob } from './modules/scheduler/data/entities.js'
export { SchedulerService } from './modules/scheduler/services/schedulerService.js'
export type { ScheduleRegistration } from './modules/scheduler/services/schedulerService.js'

// Parsers and utilities
export {
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_CRON_FIELD_LENGTH,
  MAX_CRON_FIELD_LIST_ITEMS,
  parseCronExpression,
  validateCron,
  validateCronExpression,
} from './modules/scheduler/lib/cronParser.js'
export type { CronValidationResult } from './modules/scheduler/lib/cronParser.js'
export { parseInterval, validateInterval, intervalToHuman } from './modules/scheduler/lib/intervalParser.js'
export { calculateNextRun, recalculateNextRun } from './modules/scheduler/lib/nextRunCalculator.js'
