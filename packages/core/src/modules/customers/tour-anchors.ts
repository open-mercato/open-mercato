import { defineTourAnchors } from '@open-mercato/shared/lib/guided-tours/registry'

export const tourAnchors = defineTourAnchors([
  {
    id: 'customers.people.create-button',
    description: 'Button that opens the new person form.',
    routes: ['/backend/customers/people'],
  },
  {
    id: 'customers.people.row',
    description: 'A row in the people list.',
    routes: ['/backend/customers/people'],
    params: { id: 'string' },
  },
  {
    id: 'customers.person.call-notes',
    description: 'Description field of the activity composer on the person detail page (call is the default activity type).',
    routes: ['/backend/customers/people/:id', '/backend/customers/people-v2/:id'],
  },
  {
    id: 'customers.person.add-activity',
    description: 'The add activity composer on the person detail Activities tab.',
    routes: ['/backend/customers/people/:id', '/backend/customers/people-v2/:id'],
  },
  {
    id: 'customers.person.upcoming',
    description: 'Planned and upcoming appointments card on the person detail Activities tab.',
    routes: ['/backend/customers/people-v2/:id'],
  },
  {
    id: 'customers.person.tasks',
    description: 'Tasks tab content on the person detail page.',
    routes: ['/backend/customers/people/:id', '/backend/customers/people-v2/:id'],
  },
  {
    id: 'customers.calendar.day-view',
    description: 'The calendar time grid while the day view is active.',
    routes: ['/backend/calendar'],
  },
  {
    id: 'customers.calendar.event',
    description: 'An appointment block in the calendar day or week grid. Params: id (interaction id) and time (HH:mm start in the display timezone).',
    routes: ['/backend/calendar'],
    params: { id: 'string', time: 'string' },
  },
  {
    id: 'customers.calendar.event-cancel',
    description: 'Cancel event action in the calendar event preview.',
    routes: ['/backend/calendar'],
  },
  {
    id: 'customers.calendar.event-source',
    description: 'Source badge (e.g. voice_agent) in the calendar event preview.',
    routes: ['/backend/calendar'],
  },
])
