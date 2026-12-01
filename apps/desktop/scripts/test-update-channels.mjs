/** Qualify the built updater with the pinned Electron runtime and private loopback feeds. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { recordVerifiedVersions } from '../tests/updates/electron-updater/versions.mjs'

if (!['win32', 'darwin'].includes(process.platform)) throw new Error('Qualification requires Windows or macOS')
const [mode, ...extra] = process.argv.slice(2)
if (extra.length !== 0 || ![undefined, '--record', '--retry', '--packaged-retry'].includes(mode)) {
  throw new Error('Usage: test-update-channels.mjs [--record | --retry | --packaged-retry]')
}
if ((mode === '--retry' || mode === '--packaged-retry') && process.platform !== 'win32') throw new Error('NSIS retry qualification requires Windows')

const root = await mkdtemp(join(tmpdir(), 'desktop-updater-'))
const userData = join(root, 'electron')
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$/iu.test(name)))

async function run(fixture, args = []) {
  const { default: electron } = await import('electron')
  const label = args[0] ?? 'channels'
  const child = spawn(electron, [
    fileURLToPath(new URL(fixture, import.meta.url)), ...args, '--user-data-dir=' + userData,
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
  ], {
    env: { ...environment, DSH_CHANNEL_TEST_ROOT: root }, stdio: 'inherit', windowsHide: true,
  })
  let timedOut = false
  const deadline = setTimeout(() => { timedOut = true; child.kill() }, 30_000)
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    if (timedOut) throw new Error(label + ' qualification timed out after 30000 ms')
    if (result.signal !== null) throw new Error(label + ' qualification ended on ' + result.signal)
    if (result.code !== 0) throw new Error(label + ' qualification failed with exit ' + result.code)
  } finally {
    clearTimeout(deadline)
  }
}

try {
  await mkdir(userData)
  if (mode === '--retry' || mode === '--packaged-retry') {
    const { qualifyWindowsUpdaterRetry } = await import('../tests/updates/electron-updater/retry-qualification.mjs')
    if (mode === '--packaged-retry') {
      const { packagedRetryBuild, qualifyPackagedRetry } = await import('../tests/updates/electron-updater/packaged-retry-qualification.mjs')
      const build = packagedRetryBuild()
      await qualifyWindowsUpdaterRetry(root, () => qualifyPackagedRetry(root, build.version), build)
    } else {
      await qualifyWindowsUpdaterRetry(root, args => run('../tests/fixtures/updater-retry.mjs', args))
    }
  } else {
    await run('../tests/updates/electron-updater/qualification.mjs')
    if (mode === '--record') await recordVerifiedVersions()
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
