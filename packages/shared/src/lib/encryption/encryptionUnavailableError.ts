import { CrudHttpError } from '../crud/errors'

export class EncryptionUnavailableError extends CrudHttpError {
  readonly code = 'ENCRYPTION_UNAVAILABLE'

  constructor() {
    super(503, { error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' })
    this.name = 'EncryptionUnavailableError'
  }
}
