import { makeCrudRoute, type CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { CatalogPriceKind } from '../data/entities'

export function createCatalogPriceKindList<TQuery>(
  options: Pick<CrudFactoryOptions<never, never, TQuery>, 'metadata' | 'list' | 'indexer'>,
) {
  return makeCrudRoute({
    ...options,
    orm: {
      entity: CatalogPriceKind,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: 'deletedAt',
    },
  }).GET
}
