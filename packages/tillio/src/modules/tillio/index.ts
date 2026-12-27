export const metadata = {
  id: 'tillio',
  title: 'Tillio Telephony',
  description: 'Tillio VoIP provider for the phone_calls hub (Ringostat operator).',
  requires: ['integrations', 'phone_calls'],
  optionalRequires: ['progress'],
}

export { features } from './acl'
