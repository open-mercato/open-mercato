import type { EntityManager } from '@mikro-orm/postgresql'

export function tableHasColumn(em: EntityManager, table: string, column: string): boolean {
  for (const meta of em.getMetadata().getAll().values()) {
    if (meta.tableName !== table) continue
    if (meta.props.some((property) => property.fieldNames?.includes(column))) return true
  }
  return false
}
