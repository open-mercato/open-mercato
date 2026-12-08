/**
 * Response bodies recorded on 2026-12-06 from a HashiCorp Vault 2.2.2 dev server (`hashicorp/vault:2.2.2`,
 * KV v2 mounted at `secret/`). Request ids and timestamps are the recorded values; tenant ids are test ids.
 */

export type RecordedVaultResponse = { status: number; body: unknown }

const RECORDED_TENANT_PATH = 'nomount/data/tenant_key_00000000-0000-4000-8000-000000000001'

export const vault222Responses = {
  absent: { status: 404, body: { errors: [] } },
  noHandlerForRoute: {
    status: 404,
    body: { errors: [`no handler for route "${RECORDED_TENANT_PATH}". route entry not found.`] },
  },
  kvV2InvalidPath: {
    status: 404,
    body: {
      request_id: '59208cbd-914e-f839-36a9-74313922709e',
      lease_id: '',
      renewable: false,
      lease_duration: 0,
      data: null,
      wrap_info: null,
      warnings: [
        "Invalid path for a versioned K/V secrets engine. See the API docs for the appropriate API endpoints to use. If using the Vault CLI, use 'vault kv get' for this operation.",
      ],
      auth: null,
      mount_type: '',
    },
  },
  invalidToken: {
    status: 403,
    body: { errors: ['2 errors occurred:\n\t* permission denied\n\t* invalid token\n\n'] },
  },
  permissionDenied: {
    status: 403,
    body: { errors: ['1 error occurred:\n\t* permission denied\n\n'] },
  },
  rateLimited: {
    status: 429,
    body: { errors: ['request path "secret/data/tenant_key_00000000-0000-4000-8000-000000000003": rate limit quota exceeded'] },
  },
  softDeleted: {
    status: 404,
    body: {
      request_id: '92eea709-8464-c7da-6434-417bca4e1a84',
      lease_id: '',
      renewable: false,
      lease_duration: 0,
      data: {
        data: null,
        metadata: {
          created_time: '2026-12-05T23:34:16.039147054Z',
          custom_metadata: null,
          deletion_time: '2026-12-05T23:34:16.052706012Z',
          destroyed: false,
          version: 1,
        },
      },
      wrap_info: null,
      warnings: null,
      auth: null,
      mount_type: '',
    },
  },
  destroyed: {
    status: 404,
    body: {
      request_id: 'b81388e9-7700-f5b4-1dd8-69696572759b',
      lease_id: '',
      renewable: false,
      lease_duration: 0,
      data: {
        data: null,
        metadata: {
          created_time: '2026-12-05T23:34:16.09192222Z',
          custom_metadata: null,
          deletion_time: '',
          destroyed: true,
          version: 1,
        },
      },
      wrap_info: null,
      warnings: null,
      auth: null,
      mount_type: '',
    },
  },
  casConflict: {
    status: 400,
    body: { errors: ['check-and-set parameter did not match the current version'] },
  },
} satisfies Record<string, RecordedVaultResponse>
