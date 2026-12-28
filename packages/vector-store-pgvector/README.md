# @open-mercato/vector-store-pgvector

Default PostgreSQL (`pgvector`) vector-store provider for Open Mercato (`open-mercato/pgvector`, contract version 1).

## Selection

PostgreSQL (`pgvector`) is selected automatically when `VECTOR_STORE_PROVIDER` is unset, or explicitly via:

```bash
VECTOR_STORE_PROVIDER=open-mercato/pgvector
```

## Configuration

| Environment variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string with the `vector` extension installed |
| `SEARCH_PGVECTOR_SCHEMA` | No | Schema for the vector search table (default: `public`) |
| `SEARCH_PGVECTOR_TABLE` | No | Vector table name (default: `vector_search`) |
| `SEARCH_PGVECTOR_DIMENSION` | No | Expected vector column dimension (default: `1536`) |
| `SEARCH_PGVECTOR_DISTANCE_METRIC` | No | Distance operator: `cosine`, `euclidean`, or `inner` (default: `cosine`) |
