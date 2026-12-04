import * as React from 'react'
import Link from 'next/link'
import { Building2, RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/backend/EmptyState'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useConnectChannel } from '@open-mercato/core/modules/communication_channels/lib/use-connect-channel'
import { findOrganizationName, type ContactsImportGate as GateState } from './gates'
import {
  COMMUNICATION_CHANNELS_PROFILE_PATH,
  CONTACTS_IMPORT_PAGE_PATH,
  MS365_INTEGRATION_PATH,
} from './types'
import { reportContactsImportUiError } from './uiErrors'

const ORGANIZATION_SWITCHER_PATH = '/api/directory/organization-switcher'

function ReconnectGate({ kind }: { kind: 'contacts_scope_missing' | 'reauth_required' }) {
  const t = useT()
  const { connect, pending } = useConnectChannel({ providerKey: 'ms365', returnUrl: CONTACTS_IMPORT_PAGE_PATH })
  const title = kind === 'reauth_required'
    ? t('channel_ms365.contactsImport.gates.reauthRequired.title', 'Reconnect your Microsoft 365 mailbox')
    : t('channel_ms365.contactsImport.gates.scopeMissing.title', 'Contacts access has not been granted yet')
  const description = kind === 'reauth_required'
    ? t('channel_ms365.contactsImport.gates.reauthRequired.description', 'Microsoft 365 no longer accepts the saved sign-in. Reconnect the mailbox to read your contacts.')
    : t('channel_ms365.contactsImport.gates.scopeMissing.description', 'Your mailbox was connected before contacts import was enabled. Reconnect it and accept the Contacts.Read permission.')
  return (
    <Alert status="warning" data-testid="contacts-import-gate" data-gate={kind}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{description}</AlertDescription>
      <div className="mt-3">
        <Button type="button" variant="outline" onClick={() => void connect()} disabled={pending}>
          <RefreshCw aria-hidden="true" />
          {pending
            ? t('channel_ms365.contactsImport.gates.reconnecting', 'Connecting…')
            : t('channel_ms365.contactsImport.gates.reconnect', 'Reconnect Microsoft 365')}
        </Button>
      </div>
    </Alert>
  )
}

function OtherOrganizationGate({ organizationId }: { organizationId: string | null }) {
  const t = useT()
  const [resolvedName, setResolvedName] = React.useState<string | null>(null)

  React.useEffect(() => {
    setResolvedName(null)
    if (!organizationId) return
    let cancelled = false
    void apiCall<{ items?: unknown }>(ORGANIZATION_SWITCHER_PATH)
      .then((call) => {
        if (cancelled || !call.ok) return
        setResolvedName(findOrganizationName(call.result?.items, organizationId))
      })
      .catch((error: unknown) => reportContactsImportUiError(error, 'organization_lookup'))
    return () => { cancelled = true }
  }, [organizationId])

  return (
    <Alert status="information" data-testid="contacts-import-gate" data-gate="channel_in_other_organization">
      <AlertTitle>{t('channel_ms365.contactsImport.gates.otherOrganization.title', 'Your mailbox is connected in another organization')}</AlertTitle>
      <AlertDescription>
        {resolvedName
          ? t(
              'channel_ms365.contactsImport.gates.otherOrganization.description',
              'Your mailbox is connected in {organization}. Switch to that organization to import contacts. Reconnecting does not move the mailbox.',
              { organization: resolvedName },
            )
          : t(
              'channel_ms365.contactsImport.gates.otherOrganization.descriptionUnnamed',
              'Your mailbox is connected in your home organization. Switch to it to import contacts. Reconnecting does not move the mailbox.',
            )}
      </AlertDescription>
    </Alert>
  )
}

function CommunicationChannelsLink() {
  const t = useT()
  return (
    <div className="mt-3">
      <Button asChild variant="outline">
        <Link href={COMMUNICATION_CHANNELS_PROFILE_PATH}>
          {t('channel_ms365.contactsImport.gates.notConnected.action', 'Open communication channels')}
        </Link>
      </Button>
    </div>
  )
}

export function ContactsImportGate({ gate, canConfigure }: { gate: GateState; canConfigure: boolean }) {
  const t = useT()

  if (gate.kind === 'crm_unavailable') {
    return (
      <div data-testid="contacts-import-gate" data-gate="crm_unavailable">
        <EmptyState
          icon={<Building2 aria-hidden="true" />}
          title={t('channel_ms365.contactsImport.gates.crmUnavailable.title', 'The CRM is not available')}
          description={t('channel_ms365.contactsImport.gates.crmUnavailable.description', 'Contacts can only be imported when the Customers module is enabled.')}
        />
      </div>
    )
  }

  if (gate.kind === 'crm_permission') {
    return (
      <Alert status="warning" data-testid="contacts-import-gate" data-gate="crm_permission">
        <AlertTitle>{t('channel_ms365.contactsImport.gates.crmPermission.title', 'You cannot view CRM records')}</AlertTitle>
        <AlertDescription>
          {t(
            'channel_ms365.contactsImport.gates.crmPermission.description',
            'Reviewing contacts requires the "{features}" permissions. Ask an administrator to grant them.',
            { features: 'customers.people.view, customers.companies.view' },
          )}
        </AlertDescription>
      </Alert>
    )
  }

  if (gate.kind === 'channel_not_connected') {
    return (
      <Alert status="information" data-testid="contacts-import-gate" data-gate="channel_not_connected">
        <AlertTitle>{t('channel_ms365.contactsImport.gates.notConnected.title', 'Connect your Microsoft 365 mailbox')}</AlertTitle>
        <AlertDescription>
          {t('channel_ms365.contactsImport.gates.notConnected.description', 'Connect your mailbox under Profile → Communication channels, then come back to import your Outlook contacts.')}
        </AlertDescription>
        <CommunicationChannelsLink />
      </Alert>
    )
  }

  if (gate.kind === 'channel_without_organization') {
    return (
      <Alert status="warning" data-testid="contacts-import-gate" data-gate="channel_without_organization">
        <AlertTitle>{t('channel_ms365.contactsImport.gates.withoutOrganization.title', 'Your mailbox is not connected to an organization')}</AlertTitle>
        <AlertDescription>
          {t(
            'channel_ms365.contactsImport.gates.withoutOrganization.description',
            'Your mailbox was connected without an organization, so contacts cannot be imported from it. Remove it under Profile → Communication channels (Disconnect), then connect it again with an organization selected.',
          )}
        </AlertDescription>
        <CommunicationChannelsLink />
      </Alert>
    )
  }

  if (gate.kind === 'organization_scope_required') {
    return (
      <Alert status="information" data-testid="contacts-import-gate" data-gate="organization_scope_required">
        <AlertTitle>{t('channel_ms365.contactsImport.gates.organizationRequired.title', 'Select an organization')}</AlertTitle>
        <AlertDescription>
          {t('channel_ms365.contactsImport.gates.organizationRequired.description', 'Contacts are imported into one organization. Select a single organization in the organization switcher to continue.')}
        </AlertDescription>
      </Alert>
    )
  }

  if (gate.kind === 'contacts_import_disabled') {
    return (
      <Alert status="information" data-testid="contacts-import-gate" data-gate="contacts_import_disabled">
        <AlertTitle>{t('channel_ms365.contactsImport.gates.disabled.title', 'Contacts import is turned off')}</AlertTitle>
        <AlertDescription>
          {t('channel_ms365.contactsImport.gates.disabled.description', 'An administrator must enable contacts import in the Microsoft 365 integration settings.')}
        </AlertDescription>
        {canConfigure ? (
          <div className="mt-3">
            <Button asChild variant="outline">
              <Link href={MS365_INTEGRATION_PATH}>
                {t('channel_ms365.contactsImport.gates.disabled.action', 'Open Microsoft 365 settings')}
              </Link>
            </Button>
          </div>
        ) : null}
      </Alert>
    )
  }

  if (gate.kind === 'contacts_scope_missing' || gate.kind === 'reauth_required') {
    return <ReconnectGate kind={gate.kind} />
  }

  return <OtherOrganizationGate organizationId={gate.organizationId ?? null} />
}
