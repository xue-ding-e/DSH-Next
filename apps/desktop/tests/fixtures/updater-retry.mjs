/** Exercise cached Next installers through real NSIS launch, elevation fallback, and shutdown ordering. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { app } from 'electron'
import updaterModule from 'electron-updater'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import { DesktopUpdateCoordinator } from '../../lib/types/update-coordinator.js'

const directory = process.env.DSH_CHANNEL_TEST_ROOT
const [scenario, installedVersion, version, sha512] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(directory && installedVersion && version && sha512)
const userData = join(directory, 'electron')
app.setPath('userData', userData)

async function main() {
  await app.whenReady()
  const forbidden = () => { throw new Error('Unexpected updater relaunch or automatic install') }
  const quitRequests = []
  let spawnAcknowledged = false
  const observeQuit = () => { quitRequests.push({ spawnAcknowledged }) }
  const beforeQuit = event => {
    event.preventDefault()
    observeQuit()
  }
  app.on('before-quit', beforeQuit)
  const updater = new updaterModule.NsisUpdater(undefined, {
    version: installedVersion,
    name: 'next-update-retry-qualification',
    isPackaged: true,
    appUpdateConfigPath: join(directory, 'app-update.yml'),
    userDataPath: userData,
    baseCachePath: directory,
    whenReady: () => app.whenReady(),
    quit: observeQuit,
    relaunch: forbidden,
    onQuit: forbidden,
  })
  updater.logger = null
  // The injected AppAdapter needs a transport until the coordinator configures it.
  updater.httpExecutor = new ElectronHttpExecutor()

  const handoffs = []
  let nextLaunch
  function expectLaunch() {
    assert.equal(nextLaunch, undefined)
    const expected = Promise.withResolvers()
    nextLaunch = expected
    return expected.promise
  }
  updater.spawnLog = (path, args) => {
    const expected = nextLaunch
    nextLaunch = undefined
    const ack = Promise.withResolvers()
    const attempt = { path, args, ack }
    handoffs.push(attempt)
    if (expected === undefined) return Promise.reject(new Error('Unexpected installer launch'))
    expected.resolve(attempt)
    return ack.promise
  }
  async function observeLaunch(started, operation, expectedPath, expectedArgs) {
    const launch = await Promise.race([started, operation.then(state => {
      assert.fail('Install settled before the expected installer launch: ' + JSON.stringify(state))
    })])
    assert.equal(launch.path, expectedPath)
    assert.deepEqual(launch.args, expectedArgs)
    // electron-updater 6.8.9 schedules quit with setImmediate even while spawn is pending.
    await nextTurn()
    assert.deepEqual(quitRequests, [], 'Installer launch has not been acknowledged')
    return launch.ack
  }
  async function assertInstallFailure(operation, error) {
    const result = await operation
    await nextTurn()
    assert.deepEqual(quitRequests, [], 'Installer launch failed')
    assert.equal(result.phase, 'error', JSON.stringify(result))
    assert.equal(result.failedOperation, 'install')
    assert.equal(result.version, version)
    assert.ok(result.message.includes(error.message), result.message)
    assert.equal(updates.canRetryInstall, true)
  }
  const updates = new DesktopUpdateCoordinator(state => state, async () => true,
    updater, () => true, () => installedVersion, undefined, 'rc', undefined, undefined, true)
  try {
    const checked = await updates.check()
    assert.deepEqual(checked, { phase: scenario === 'reopen' ? 'ready' : 'available', version })
    assert.equal(handoffs.length, 0, 'A check cannot hand off the installer')
    if (scenario === 'empty-cache' || scenario === 'corrupt-cache') return

    if (scenario === 'interrupt') {
      const result = await updates.download(version)
      assert.equal(result.phase, 'error', JSON.stringify(result))
      assert.equal(result.failedOperation, 'download')
      assert.equal(handoffs.length, 0)
      return
    }

    assert.ok(scenario === 'resume' || scenario === 'reopen')
    if (scenario === 'resume') {
      assert.deepEqual(await updates.download(version), { phase: 'ready', version })
      assert.equal(handoffs.length, 0, 'A completed download requires a separate install confirmation')
    }
    const installer = updater.installerPath
    assert.equal(typeof installer, 'string', 'The verified installer must be ready for handoff')
    const args = ['--updated', '/S', '--force-run']
    const started = expectLaunch()
    const failedInstall = updates.install(version)
    const direct = await observeLaunch(started, failedInstall, installer, args)
    const launchError = Object.assign(new Error('Qualification installer launch failed'), { code: 'EIO' })
    direct.reject(launchError)
    await assertInstallFailure(failedInstall, launchError)

    if (scenario === 'resume') {
      const retryStarted = expectLaunch()
      const failedElevation = updates.install(version)
      const retry = await observeLaunch(retryStarted, failedElevation, installer, args)
      const elevationStarted = expectLaunch()
      retry.reject(Object.assign(new Error('Qualification installer requires elevation'), { code: 'EACCES' }))
      const elevation = await observeLaunch(elevationStarted, failedElevation,
        join(process.resourcesPath, 'elevate.exe'), [installer, ...args])
      const elevationError = Object.assign(new Error('Qualification installer elevation failed'), { code: 'EIO' })
      elevation.reject(elevationError)
      await assertInstallFailure(failedElevation, elevationError)

      const successStarted = expectLaunch()
      const succeeded = updates.install(version)
      const success = await observeLaunch(successStarted, succeeded, installer, args)
      const duplicate = updates.install(version)
      spawnAcknowledged = true
      success.resolve(true)
      for (const state of await Promise.all([succeeded, duplicate])) {
        assert.deepEqual(state, { phase: 'installing', version })
      }
      await updates.install(version)
      await nextTurn()
      assert.equal(handoffs.length, 4, 'Duplicate confirmations must not start a second installer')
      assert.deepEqual(quitRequests, [{ spawnAcknowledged: true }], 'A successful handoff must request quit once')
    } else {
      assert.equal(handoffs.length, 1)
    }

    const file = await realpath(installer)
    const pathFromRoot = relative(await realpath(directory), file)
    assert.ok(pathFromRoot && !pathFromRoot.startsWith('..') && !isAbsolute(pathFromRoot), 'Installer must stay in the private cache')
    const localInstaller = await readFile(file)
    assert.equal(createHash('sha512').update(localInstaller).digest('base64'), sha512)
    if (scenario === 'reopen') {
      // A same-size change exercises content verification in the next Electron process.
      localInstaller[0] ^= 0xff
      await writeFile(file, localInstaller)
    }
  } finally {
    updates.dispose()
    app.off('before-quit', beforeQuit)
  }
}

void main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
