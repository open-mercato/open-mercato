import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { membershipContract } from '@open-mercato/shared/lib/query/__tests__/membershipContract'
import { HybridQueryEngine } from '../lib/engine'

membershipContract(process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL, 'index', (db) => {
  const fallback = new BasicQueryEngine({} as never, () => db)
  return new HybridQueryEngine({ getKysely: () => db } as never, fallback)
})
