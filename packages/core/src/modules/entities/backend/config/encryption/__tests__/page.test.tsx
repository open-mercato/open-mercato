/** @jest-environment node */
import { isValidElement } from 'react'
import EncryptionSettingsPage from '../page'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { getEntityFields } from '@open-mercato/shared/lib/encryption/entityFields'
import { isSystemEntitySelectable } from '@open-mercato/shared/lib/entities/system-entities'

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/entityFields', () => ({
  getEntityFields: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({
  isSystemEntitySelectable: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: 'Page',
  PageBody: 'PageBody',
}))

jest.mock('../../../../components/EncryptionManager', () => ({
  EncryptionManager: 'EncryptionManager',
}))

const mockGetEntityIds = jest.mocked(getEntityIds)
const mockGetEntityFields = jest.mocked(getEntityFields)
const mockIsSystemEntitySelectable = jest.mocked(isSystemEntitySelectable)

function extractEntityFieldsProp(element: unknown): Record<string, string[]> {
  expect(isValidElement(element)).toBe(true)
  const pageBody = (element as { props: { children: unknown } }).props.children
  expect(isValidElement(pageBody)).toBe(true)
  const manager = (pageBody as { props: { children: unknown } }).props.children
  expect(isValidElement(manager)).toBe(true)
  return (manager as { props: { entityFieldsById: Record<string, string[]> } }).props.entityFieldsById
}

describe('EncryptionSettingsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSystemEntitySelectable.mockImplementation((entityId: string) => entityId !== 'entities:reserved_internal')
  })

  it('passes plain deduplicated column names keyed by selectable entityId', () => {
    mockGetEntityIds.mockReturnValue({
      customers: {
        customer_entity: 'customers:customer_entity',
      },
      dashboards: {
        dashboard_layout: 'dashboards:dashboard_layout',
      },
      entities: {
        reserved_internal: 'entities:reserved_internal',
        empty_entity: 'entities:empty_entity',
        missing_fields: 'entities:missing_fields',
      },
    })
    mockGetEntityFields.mockImplementation((slug: string) => {
      if (slug === 'customer_entity') {
        return {
          displayName: 'display_name',
          primaryPhone: ' primary_phone ',
          primaryPhoneDup: 'primary_phone',
          status: 'status',
          blank: '   ',
        }
      }
      if (slug === 'dashboard_layout') {
        return {
          layoutJson: 'layout_json',
        }
      }
      if (slug === 'reserved_internal') {
        return {
          secret: 'secret',
        }
      }
      if (slug === 'empty_entity') {
        return {
          blank: '  ',
        }
      }
      return undefined
    })

    const entityFieldsById = extractEntityFieldsProp(EncryptionSettingsPage())

    expect(mockGetEntityIds).toHaveBeenCalledWith(false)
    expect(mockGetEntityFields).not.toHaveBeenCalledWith('reserved_internal')
    expect(entityFieldsById).toEqual({
      'customers:customer_entity': ['display_name', 'primary_phone', 'status'],
      'dashboards:dashboard_layout': ['layout_json'],
    })
  })

  it('returns an empty map when the entity registry is not registered', () => {
    mockGetEntityIds.mockReturnValue({})

    const entityFieldsById = extractEntityFieldsProp(EncryptionSettingsPage())

    expect(entityFieldsById).toEqual({})
    expect(mockGetEntityFields).not.toHaveBeenCalled()
  })
})
