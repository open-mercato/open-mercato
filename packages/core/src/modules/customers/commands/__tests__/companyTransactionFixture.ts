import type { TransactionEventArgs } from '@mikro-orm/core'
import { transactionCommitSubscriber } from '@open-mercato/shared/lib/db/afterCommit'

export function companyTransactionFixture() {
  let transaction = {}
  const subscribers = new Set([transactionCommitSubscriber])
  return {
    getContext: () => ({
      getTransactionContext: () => transaction,
      getEventManager: () => ({ getSubscribers: () => subscribers }),
    }),
    async complete(outcome: 'commit' | 'rollback') {
      const event = { transaction } as TransactionEventArgs
      transaction = {}
      if (outcome === 'commit') await transactionCommitSubscriber.afterTransactionCommit?.(event)
      else await transactionCommitSubscriber.afterTransactionRollback?.(event)
    },
  }
}
