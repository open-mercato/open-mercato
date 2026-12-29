import PortalSecurityPage from '../../../../components/portal/PortalSecurityPage'

type Props = { params: { orgSlug: string } }

export default function PortalSecurityRoute({ params }: Props) {
  return <PortalSecurityPage orgSlug={params.orgSlug} />
}
