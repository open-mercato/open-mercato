'use strict'

// Resolve Jest from the calling workspace package so `node --experimental-vm-modules`
// launches the package's own Jest binary across platforms without overriding NODE_OPTIONS.
require(require.resolve('jest/bin/jest', { paths: [process.cwd()] }))
