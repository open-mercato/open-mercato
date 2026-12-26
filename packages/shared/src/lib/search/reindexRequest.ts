/** Shared wire contract for search settings and per-entity query index actions. */
type ReindexRequest =
  | { backend: 'vector'; entityId?: string; purgeFirst: boolean }
  | { backend: 'fulltext'; entityId?: string; action: 'clear' | 'recreate' | 'reindex'; useQueue?: boolean }

export function searchReindexRequest({ backend, ...payload }: ReindexRequest) {
  const url = backend === 'vector' ? '/api/search/embeddings/reindex' : '/api/search/reindex'
  return [url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }] as const
}
