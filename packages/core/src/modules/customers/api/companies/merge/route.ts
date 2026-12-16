import { customerMergeRoute } from '../../../lib/entityMergeRoute'

const route = customerMergeRoute('company')
export const metadata = route.metadata
export const openApi = route.openApi
export const GET = route.GET
export const POST = route.POST
