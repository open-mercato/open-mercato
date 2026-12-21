import { buildNextStartArgs } from '../next-start-args'

it('binds only to the explicitly configured hostname', () => {
  expect(buildNextStartArgs('next', { OM_SERVER_HOSTNAME: ' 127.0.0.1 ' })).toEqual(['next', 'start', '--hostname', '127.0.0.1'])
  expect(buildNextStartArgs('next', { HOSTNAME: 'machine', OM_SERVER_HOSTNAME: ' ' })).toEqual(['next', 'start'])
})
