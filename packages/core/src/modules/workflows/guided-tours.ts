import { defineGuidedTours } from '@open-mercato/shared/lib/guided-tours/tour-definition'

export const guidedTours = defineGuidedTours([
  {
    id: 'workflows.first-run',
    version: 1,
    titleKey: 'workflows.tours.firstRun.title',
    requiredFeatures: ['workflows.definitions.view', 'workflows.instances.create'],
    autoStart: false,
    steps: [
      {
        key: 'pick-definition',
        anchor: 'workflows.definitions.row',
        route: '/backend/definitions',
        titleKey: 'workflows.tours.firstRun.definitions.title',
        bodyKey: 'workflows.tours.firstRun.definitions.body',
        placement: 'bottom',
        advanceOn: { type: 'route', route: '/backend/definitions/visual-editor' },
      },
      {
        key: 'review-steps',
        anchor: 'workflows.definition.steps',
        route: '/backend/definitions/visual-editor',
        titleKey: 'workflows.tours.firstRun.steps.title',
        bodyKey: 'workflows.tours.firstRun.steps.body',
        placement: 'auto',
        advanceOn: { type: 'next' },
      },
      {
        key: 'start-instance',
        anchor: 'workflows.definition.start-button',
        route: '/backend/definitions/visual-editor',
        titleKey: 'workflows.tours.firstRun.start.title',
        bodyKey: 'workflows.tours.firstRun.start.body',
        placement: 'bottom',
        advanceOn: { type: 'event', event: 'workflows.instance.started' },
      },
      {
        key: 'follow-instance',
        anchor: 'workflows.instances.row',
        route: '/backend/instances',
        titleKey: 'workflows.tours.firstRun.instances.title',
        bodyKey: 'workflows.tours.firstRun.instances.body',
        placement: 'bottom',
        advanceOn: { type: 'click' },
      },
    ],
  },
])
