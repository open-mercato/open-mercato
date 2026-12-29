import { spawn } from 'node:child_process'
import { watch } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
let building = false
let rerun = false

function runBuild() {
  if (building) {
    rerun = true
    return
  }
  building = true
  const child = spawn('node', [join(__dirname, 'build.mjs')], { stdio: 'inherit' })
  child.on('exit', () => {
    building = false
    if (rerun) {
      rerun = false
      runBuild()
    }
  })
}

runBuild()
watch(join(__dirname, 'src'), { recursive: true }, () => runBuild())
