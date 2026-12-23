import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { diagnoseCollaboration } from './lib/collabDoctor'

const configurationKeys = {
  mode: 'DOCUMENTS_COLLAB_MODE',
  port: 'DOCUMENTS_COLLAB_PORT',
  origin: 'APP_URL / NEXT_PUBLIC_APP_URL',
  endpoint: 'DOCUMENTS_COLLAB_URL / NEXT_PUBLIC_DOCUMENTS_COLLAB_URL',
  secret: 'DOCUMENTS_COLLAB_JWT_SECRET_V2',
}

const doctor: ModuleCli = {
  command: 'doctor',
  help: 'mercato documents doctor',
  async run() {
    const { translate } = await resolveTranslations()
    const result = await diagnoseCollaboration(process.env)
    const prefix = `[documents] mode=${result.mode} status=${result.status}`
    if (result.status === 'disabled') {
      console.log(prefix, translate('documents.doctor.disabled', 'Collaboration is disabled.'))
      return
    }
    if (result.status === 'invalid') {
      console.error(prefix, translate('documents.doctor.invalid', 'Check the collaboration configuration.'), configurationKeys[result.error ?? 'endpoint'])
      process.exitCode = 1
      return
    }
    if (result.needsDevSecret) {
      console.log(translate('documents.doctor.ephemeral', 'Development uses a temporary signing key supplied by the supervisor.'))
    }
    const check = `${prefix} port=${result.port} GET /healthz`
    if (result.status === 'ready') {
      console.log(check, 'routing=unverified sync=unverified', translate('documents.doctor.ready', 'Collaboration service ready. Verify public WebSocket routing and document sync in the editor.'))
      return
    }
    console.error(check, result.status === 'unavailable'
      ? translate('documents.doctor.unavailable', 'The service did not pass the collaboration readiness check.')
      : translate('documents.doctor.unreachable', 'Could not reach the collaboration health endpoint.'))
    process.exitCode = 1
  },
}

const documentsCommands: ModuleCli[] = [doctor]
export default documentsCommands
