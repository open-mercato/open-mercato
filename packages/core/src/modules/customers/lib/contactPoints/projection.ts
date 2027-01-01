import type { CustomerEntity } from '../../data/entities'
import type { ContactPointKind } from './constants'

export function readProjection(parent: CustomerEntity, kind: ContactPointKind): string | null {
  return (kind === 'email' ? parent.primaryEmail : parent.primaryPhone) ?? null
}

export function setProjection(parent: CustomerEntity, kind: ContactPointKind, value: string | null): boolean {
  if (readProjection(parent, kind) === value) return false
  if (kind === 'email') parent.primaryEmail = value
  else parent.primaryPhone = value
  return true
}
