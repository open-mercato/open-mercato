import PortalMfaSetupPage from '../../../../../components/portal/PortalMfaSetupPage'

type Props = { params: { orgSlug: string } }

export default function PortalMfaSetupRoute({ params }: Props) {
  return <PortalMfaSetupPage orgSlug={params.orgSlug} />
}
