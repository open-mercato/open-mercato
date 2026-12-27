import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { inventoryReservationReleaseSchema } from '../../../data/validators'
import { executeWmsCustomPostRoute } from '../helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['wms.manage_reservations'] },
}

export async function POST(request: Request) {
  return executeWmsCustomPostRoute({
    request,
    routePath: 'wms/inventory/release',
    inputSchema: inventoryReservationReleaseSchema,
    commandId: 'wms.inventory.release',
    describeResource: (input) => ({
      resourceKind: 'wms.inventoryReservation',
      resourceId: input.reservationId,
    }),
    mapSuccess: () => ({ ok: true }),
  })
}

const successSchema = z.object({ ok: z.literal(true) })
const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Release reservation',
  methods: {
    POST: {
      summary: 'Release reservation',
<<<<<<< HEAD
      description: 'Releases a previously reserved or allocated inventory reservation.',
=======
      description:
        "Releases a previously reserved or allocated inventory reservation. For a quantity release, reuse the same Idempotency-Key header when retrying the same operation. Use a new key for each independent release. Reservations with the system-only `checkout` source type belong to availability's checkout holds: this route refuses them with 400 `checkout_reservation_is_system_only`, whatever their status.",
>>>>>>> a1aec6dbbb (fix(finance): preserve posted amounts, payment settlement and warehouse reservations (#14395) (#14396))
      requestBody: { contentType: 'application/json', schema: inventoryReservationReleaseSchema },
      responses: [{ status: 200, description: 'Reservation released', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Reservation not found', schema: errorSchema },
        { status: 409, description: 'Reservation is not active or releasing it would violate balance integrity, or the Idempotency-Key was already used with different release details', schema: errorSchema },
      ],
    },
  },
}
