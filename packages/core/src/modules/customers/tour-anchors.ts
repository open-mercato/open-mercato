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
])
