# @open-mercato/vector-store-qdrant

Qualified Qdrant vector-store provider for Open Mercato (`open-mercato/qdrant`, contract version 1).

## Selection

Register `@open-mercato/vector-store-qdrant` in `src/providers/vector.ts`, run `yarn generate`, and select it via:

```bash
VECTOR_STORE_PROVIDER=open-mercato/qdrant
QDRANT_URL=http://localhost:6333
QDRANT_COLLECTION=open_mercato_vectors
```

## Configuration

| Environment variable | Required | Purpose |
| --- | --- | --- |
| `QDRANT_URL` | Yes | Base HTTP/HTTPS URL of the Qdrant server |
| `QDRANT_API_KEY` | No | Optional API key header (`api-key`) for authenticated clusters |
| `QDRANT_COLLECTION` | No | Target Qdrant collection name (default: `open_mercato_vectors`) |
| `QDRANT_DIMENSION` | No | Vector dimension used when creating a new collection (default: `1536`) |
| `QDRANT_DISTANCE` | No | Distance metric: `Cosine`, `Euclid`, or `Dot` (default: `Cosine`) |

## Notes

- Uses deterministic RFC 4122 UUIDv5 point IDs derived from `(tenantId, entityId, recordId)`.
- Replacing a record preserves its creation time. The driver serializes writes to the same point within an instance. Qdrant 1.16 and later also enforce a conditional insert across workers. On older servers, route writes for each point to a single driver instance to avoid concurrent first inserts resetting creation time.
- Creates keyword payload indexes on `tenant_id` (`is_tenant: true`), `organization_id`, `entity_id`, and integer indexes on `updated_at_ms` and `created_at_ms`.
- Declares `indexDocFilter: false` and `accessTerms: false`; SQL-table-coupled filter hooks remain opt-in and fail closed when unsupported.
