import { BasicQueryEngine } from '../engine'
import { membershipContract } from './membershipContract'

membershipContract(process.env.OM_COUNT_CAP_PG_URL, 'base', (db) => new BasicQueryEngine({} as never, () => db))
