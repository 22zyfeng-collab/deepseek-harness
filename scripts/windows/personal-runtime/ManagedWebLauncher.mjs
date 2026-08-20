import { existsSync, unlinkSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , runtimeBin, ...runtimeArgs] = process.argv
const shutdownFile = process.env.DSH_MANAGED_SHUTDOWN_FILE

if (!runtimeBin || !isAbsolute(runtimeBin)) {
  throw new Error('ManagedWebLauncher requires an absolute runtime bin path.')
}
if (!shutdownFile || !isAbsolute(shutdownFile)) {
  throw new Error('DSH_MANAGED_SHUTDOWN_FILE must be an absolute path.')
}

let stopping = false
const shutdownPoll = setInterval(() => {
  if (stopping || !existsSync(shutdownFile)) return
  stopping = true
  try { unlinkSync(shutdownFile) } catch {}
  process.emit('SIGTERM')
}, 250)
shutdownPoll.unref()

process.once('exit', () => { clearInterval(shutdownPoll) })
process.argv = [process.execPath, runtimeBin, ...runtimeArgs]
await import(pathToFileURL(runtimeBin).href)
