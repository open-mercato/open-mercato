
import { defineTourAnchors } from '@open-mercato/shared/lib/guided-tours/registry'
export const tourAnchors = defineTourAnchors([
  {
    id: 'planner.rulesets.create-button',
    description: 'Button that opens the new availability schedule form.',
    routes: ['/backend/planner/availability-rulesets'],
  },
  {
    id: 'planner.rulesets.row',
    description: 'A row in the availability schedules list.',
    routes: ['/backend/planner/availability-rulesets'],
    params: { id: 'string' },
  },
  {
    id: 'planner.schedule.slot',
    description: 'One weekly availability window (start and end time pickers) in the schedule editor. weekday is 0-6 as ordered in the editor, time is the window start (HH:mm).',
    routes: ['/backend/planner/availability-rulesets/:id'],
    params: { weekday: 'number', time: 'string' },
  },
  {
    id: 'planner.schedule.slot-remove',
    description: 'Remove button of one weekly availability window. weekday is 0-6 as ordered in the editor, time is the window start (HH:mm).',
    routes: ['/backend/planner/availability-rulesets/:id'],
    params: { weekday: 'number', time: 'string' },
  },
])
