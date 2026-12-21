import { defineTourAnchors } from '@open-mercato/shared/lib/guided-tours/registry'

export const tourAnchors = defineTourAnchors([
  {
    id: 'workflows.definitions.row',
    description: 'A row in the workflow definitions list.',
    routes: ['/backend/definitions'],
    params: { id: 'string' },
  },
  {
    id: 'workflows.definition.steps',
    description: 'The START step card on the workflow studio canvas, where the definition steps begin.',
    routes: ['/backend/definitions/visual-editor'],
  },
  {
    id: 'workflows.definition.start-button',
    description: 'Button in the workflow studio that starts a new instance of the definition.',
    routes: ['/backend/definitions/visual-editor'],
  },
  {
    id: 'workflows.instances.row',
    description: 'A row in the workflow instances list.',
    routes: ['/backend/instances'],
    params: { id: 'string' },
  },
  {
    id: 'workflows.instance.step',
    description: 'An execution timeline entry for a step the instance moved to. stepKey is the destination step id.',
    routes: ['/backend/instances/:id'],
    params: { stepKey: 'string' },
  },
  {
    id: 'workflows.tasks.complete-button',
    description: 'Button that completes the user task on the task detail page.',
    routes: ['/backend/tasks/:id'],
  },
])
