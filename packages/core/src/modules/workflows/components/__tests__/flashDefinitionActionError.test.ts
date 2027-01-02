const flashMock = jest.fn()

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => flashMock(...args) }))

import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flashDefinitionActionError } from '../flashDefinitionActionError'

describe('flashDefinitionActionError', () => {
  beforeEach(() => flashMock.mockReset())

  it('shows the reason a refusal carries', () => {
    flashDefinitionActionError(new ForbiddenError('Only the author may do this.'), 'fallback')
    expect(flashMock.mock.calls).toEqual([['Only the author may do this.', 'error']])
  })

  it('stays quiet when the shared fetch layer already named the missing features', () => {
    flashDefinitionActionError(new ForbiddenError('Forbidden', { requiredFeatures: ['workflows.definitions.edit'] }), 'fallback')
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('shows the fallback for any other failure', () => {
    flashDefinitionActionError(new Error('network down'), 'fallback')
    expect(flashMock.mock.calls).toEqual([['fallback', 'error']])
  })
})
