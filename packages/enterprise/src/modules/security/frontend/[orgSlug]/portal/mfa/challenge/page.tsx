import PortalMfaChallengePage from '../../../../../components/portal/PortalMfaChallengePage'

type Props = { params: { orgSlug: string } }

export default function PortalMfaChallengeRoute({ params }: Props) {
  return <PortalMfaChallengePage orgSlug={params.orgSlug} />
}
