import { cache } from 'react'
import { resolveSupportedLocalesForRequest } from './locale-registry'

export const resolveSupportedLocalesForServerRender = cache(resolveSupportedLocalesForRequest)
