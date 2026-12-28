jest.mock('../widget.client', () => ({ __esModule: true, default: () => null }))

import widget from '../widget'

it('is offered only when perspectives is enabled, so the brief falls back to its questions without it', () => {
  expect(widget.metadata.requiredModules).toEqual(expect.arrayContaining(['dashboards', 'perspectives']))
})
