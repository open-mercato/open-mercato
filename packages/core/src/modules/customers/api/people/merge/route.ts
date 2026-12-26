import { customerMergeRoute } from '../../../lib/entityMergeRoute'

const route = customerMergeRoute('person')
export const metadata = route.metadata
export const openApi = route.openApi
export const GET = route.GET
export const POST = route.POST
