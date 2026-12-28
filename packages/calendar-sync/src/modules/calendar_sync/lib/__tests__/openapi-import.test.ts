import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { openApi as eventDoc } from '../../api/events/[id]/route'
import { openApi as promoteDoc } from '../../api/events/[id]/promote/route'
import { openApi as linkDoc } from '../../api/interactions/[interactionId]/link/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({}))
jest.mock('../../commands/promote', () => ({}))
jest.mock('../../commands/event-link', () => ({}))
jest.mock('../runtime-deps', () => ({}))

it('loads calendar OpenAPI responses without request translations', () => {
  expect(resolveTranslations).not.toHaveBeenCalled()
  expect(eventDoc.methods?.GET?.responses).toContainEqual(expect.objectContaining({ status: 404, description: expect.any(String) }))
  expect(promoteDoc.methods?.POST?.responses).toContainEqual(expect.objectContaining({ status: 403, description: expect.any(String) }))
  expect(linkDoc.methods?.PUT?.responses).toContainEqual(expect.objectContaining({ status: 404, description: expect.any(String) }))
})
