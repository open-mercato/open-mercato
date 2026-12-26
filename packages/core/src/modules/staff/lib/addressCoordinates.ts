type AddressCoordinates = { latitude: number | null; longitude: number | null }
type LegacyCoordinates = { latitude?: unknown; longitude?: unknown; coordinates?: unknown }

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// The query engine may return decrypted JSON as a string. Only expose the two
// numeric properties in the public address representation, including zero.
export function readAddressCoordinates(row: LegacyCoordinates): AddressCoordinates {
  let payload = row.coordinates
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return { latitude: null, longitude: null }
    }
  }
  const source = payload && typeof payload === 'object' ? payload as LegacyCoordinates : row
  return { latitude: numeric(source.latitude), longitude: numeric(source.longitude) }
}

export function storeAddressCoordinates(
  input: Partial<AddressCoordinates>, previous?: LegacyCoordinates,
): { latitude: null; longitude: null; coordinates: AddressCoordinates | null } {
  const prior = readAddressCoordinates(previous ?? {})
  const latitude = input.latitude === undefined ? prior.latitude : input.latitude
  const longitude = input.longitude === undefined ? prior.longitude : input.longitude
  return {
    latitude: null,
    longitude: null,
    coordinates: latitude == null && longitude == null ? null : { latitude, longitude },
  }
}
