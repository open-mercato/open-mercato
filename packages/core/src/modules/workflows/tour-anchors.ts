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
    id: 'workflows.instance.flow-canvas',
    description: 'The run diagram on the workflow instance Flow tab, painted with each step\'s live state.',
    routes: ['/backend/instances/:id'],
  },
  {
    id: 'workflows.instance.step-node',
    description: 'A step block on the run diagram. stepKey is the step id; a running step shows its reported progress.',
    routes: ['/backend/instances/:id'],
    params: { stepKey: 'string' },
  },
  {
    id: 'workflows.instance.timeline',
    description: 'The run log (execution timeline) on the workflow instance Timeline tab.',
    routes: ['/backend/instances/:id'],
  },
  {
    id: 'workflows.instance.step-result',
    description: 'The result card of the latest attempt of a step in the run step inspector. stepKey is the step id.',
    routes: ['/backend/instances/:id'],
    params: { stepKey: 'string' },
  },
  {
    id: 'workflows.tasks.complete-button',
    description: 'Button that completes the user task on the task detail page.',
    routes: ['/backend/tasks/:id'],
  },
])
