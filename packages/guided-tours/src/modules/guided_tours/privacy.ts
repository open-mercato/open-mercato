import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'guided_tours.tour_states',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Tour progress follows the user account and is removed with user erasure.',
      },
      subjectKinds: ['auth:user'],
      tables: ['guided_tour_states'],
      handler: 'guidedToursPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['user_id'],
    },
  ],
}

export default privacy
