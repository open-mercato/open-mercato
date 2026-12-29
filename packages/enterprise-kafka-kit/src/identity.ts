import { createHash } from 'node:crypto'

export type KafkaResourceKind = 'topic' | 'group'

/**
 * Deterministic SHA-256 identity namespaced by broker-verified cluster identity
 * and resource kind ('topic' vs 'group') so distinct resource types never collide
 * and identical resources across routes always collide deterministically.
 */
export function kafkaResourceIdentity(
  clusterIdentity: string,
  kind: KafkaResourceKind,
  name: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([clusterIdentity, kind, name]))
    .digest('hex')
}
