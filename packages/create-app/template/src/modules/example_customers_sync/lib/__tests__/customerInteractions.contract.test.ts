import {
  CUSTOMER_INTERACTION_TASK_TYPE as OWNER_TASK_TYPE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE as OWNER_TODO_ADAPTER_SOURCE,
  EXAMPLE_TODO_SOURCE as OWNER_EXAMPLE_TODO_SOURCE,
} from '@open-mercato/core/modules/customers/lib/interactionCompatibility'
import { customerInteractionReader } from '@open-mercato/core/modules/customers/services/customerInteractionReader'
import {
  CUSTOMER_INTERACTION_TASK_TYPE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
  EXAMPLE_TODO_LINK_SOURCE,
  resolveCustomerInteractionReader,
  type CustomerInteractionReader,
} from '../customerInteractions'

const ownerReaderAsBridgeContract: CustomerInteractionReader = customerInteractionReader

describe('example customers sync contract with the customers module', () => {
  it('names only methods the customers-owned reader provides', () => {
    expect(Object.keys(ownerReaderAsBridgeContract).sort()).toEqual([
      'findInteractionStatus',
      'findTodoLink',
      'listTodoLinks',
      'loadInteractionSnapshot',
      'loadInteractionSummaries',
    ])
  })

  it('keeps its local copies of the customers constants in step with the owner', () => {
    expect(CUSTOMER_INTERACTION_TASK_TYPE).toBe(OWNER_TASK_TYPE)
    expect(CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE).toBe(OWNER_TODO_ADAPTER_SOURCE)
    expect(EXAMPLE_TODO_LINK_SOURCE).toBe(OWNER_EXAMPLE_TODO_SOURCE)
  })

  it('resolves the reader softly from the container', () => {
    const resolve = jest.fn((name: string) => (name === 'customerInteractionReader' ? customerInteractionReader : undefined))

    expect(resolveCustomerInteractionReader({ resolve })).toBe(customerInteractionReader)
    expect(resolve).toHaveBeenCalledWith('customerInteractionReader', { allowUnregistered: true })
    expect(resolveCustomerInteractionReader({ resolve: () => undefined })).toBeUndefined()
  })
})
