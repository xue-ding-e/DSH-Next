/** Exercise the freshly packaged Next updater through the application and its own ASAR dependencies. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { access, readFile, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

/**
 * Resolve the release build inputs on the same disposable runner used for installed lifecycle testing.
 * @returns {{ version: string, channel: string }} Release version and channel sealed into the build.
 */
export function packagedRetryBuild() {
  if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true'
    || process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || process.env.GITHUB_REPOSITORY_ID !== '1437727533') {
    throw new Error('Packaged updater qualification requires the disposable DSH-Next Windows runner')
  }
  const version = process.env.NEXT_VERSION
  const channel = process.env.NEXT_CHANNEL
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.match(channel, /^[0-9A-Za-z-]+$/)
  return { version, channel }
}

async function waitFor(observe, subject) {
  const deadline = Date.now() + 60_000
  do {
    const value = await observe()
    if (value) return value
    await delay(50)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + subject)
}

async function closeApplication(application) {
  const processHandle = application.process()
  if (processHandle.exitCode !== null || processHandle.signalCode !== null) return
  let timer
  try {
    await Promise.race([application.close(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Packaged Next did not quit')), 20_000)
    })])
  } catch (error) {
    if (processHandle.exitCode === null && processHandle.signalCode === null) {
      const exited = once(processHandle, 'exit')
      await promisify(execFile)(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(processHandle.pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 })
      await exited
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Confirm that a cached-install failure stays recoverable through the packaged Next entry.
 * @param {string} root - Private temporary profile, cache, and loopback feed configuration.
 * @param {string} version - Expected version of the current packaged executable.
 */
export async function qualifyPackagedRetry(root, version) {
  const executable = await realpath(fileURLToPath(new URL(
    '../../../.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/DSH Next.exe', import.meta.url)))
  const resources = join(dirname(executable), 'resources')
  const config = join(resources, 'app-update.yml')
  await access(join(resources, 'runtime', 'cli', 'bin', 'dsh-next.cmd'))
  const originalConfig = await readFile(config)
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|SystemDrive|WINDIR|ComSpec|Path|PATHEXT|TEMP|TMP|USERPROFILE|APPDATA)$/iu.test(name)))
  const requireWeb = createRequire(new URL('../../../../web/package.json', import.meta.url))
  const { _electron } = requireWeb('playwright')
  let application
  try {
    await writeFile(config, await readFile(join(root, 'app-update.yml')))
    application = await _electron.launch({
      executablePath: executable,
      cwd: dirname(executable),
      args: ['--user-data-dir=' + join(root, 'electron'), '--no-proxy-server', '--lang=en-US'],
      env: { ...environment, LOCALAPPDATA: root, DSH_NEXT_HOME: join(root, 'next-home'),
        DSH_HOME: join(root, 'upstream-home'), DSH_TELEMETRY_DISABLED: '1' },
      timeout: 60_000,
    })
    const identity = await application.evaluate(({ app }) => {
      const requireApp = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json')
      const updater = requireApp('electron-updater').autoUpdater
      const probe = { launches: [], quitRequests: 0 }
      const originalSpawn = updater.spawnLog
      const beforeQuit = event => {
        event.preventDefault()
        probe.quitRequests++
      }
      updater.spawnLog = (command, args) => {
        probe.launches.push({ command, args, installer: updater.installerPath })
        return new Promise((_, reject) => { probe.fail = reject })
      }
      app.on('before-quit', beforeQuit)
      probe.restore = () => {
        app.off('before-quit', beforeQuit)
        updater.spawnLog = originalSpawn
      }
      globalThis.dshPackagedUpdateProbe = probe
      return { executable: process.execPath, version: app.getVersion(), packaged: app.isPackaged,
        cliEntry: requireApp('node:fs').existsSync(app.getAppPath() + '/lib/next-cli-entry.js') }
    })
    assert.equal(identity.executable.toLowerCase(), executable.toLowerCase())
    assert.equal(identity.version, version)
    assert.equal(identity.packaged, true)
    assert.equal(identity.cliEntry, true)

    await application.firstWindow({ timeout: 60_000 })
    const isWelcome = window => window.url().startsWith('file:') && new URL(window.url()).pathname.endsWith('/welcome.html')
    const isWorkspace = window => window.url().startsWith('dsh-app://app/')
    const initial = await waitFor(() => application.windows().find(window => isWelcome(window) || isWorkspace(window)), 'Welcome or Workspace')
    if (isWelcome(initial)) {
      await initial.waitForFunction(() => typeof window.dshWelcome?.skip === 'function', undefined, { timeout: 60_000 })
      await initial.evaluate(() => window.dshWelcome.skip())
    }
    const workspace = await waitFor(() => application.windows().find(isWorkspace), 'packaged workspace')
    await workspace.waitForFunction(() => typeof window.dshDesktop?.updates?.open === 'function', undefined, { timeout: 60_000 })
    const paths = await application.evaluate(({ app }) => ({
      userData: app.getPath('userData'), nextHome: process.env.DSH_HOME, upstreamHome: process.env.DSH_NEXT_UPSTREAM_HOME,
    }))
    assert.equal(await realpath(paths.userData), await realpath(join(root, 'electron')))
    assert.equal(await realpath(paths.nextHome), await realpath(join(root, 'next-home')))
    assert.equal(paths.upstreamHome, join(root, 'upstream-home'))
    await workspace.evaluate(() => { void window.dshDesktop.updates.open() })

    const click = (labels, requireLabels = []) => waitFor(() => application.evaluate(({ webContents }, { labels, requireLabels }) => {
      const dialog = webContents.getAllWebContents().find(view => view.getURL() === 'dsh-app://shell/update-dialog.html')
      return dialog?.executeJavaScript(`(() => {
        const buttons = [...document.querySelectorAll('#actions button')].filter(item => !item.disabled)
        if (${JSON.stringify(requireLabels)}.length && !buttons.some(item => ${JSON.stringify(requireLabels)}.includes(item.textContent))) return false
        const button = buttons.find(item => ${JSON.stringify(labels)}.includes(item.textContent))
        if (!button) return false
        const label = button.textContent
        button.click()
        return label
      })()`)
    }, { labels, requireLabels }), labels.join(' / '))
    const restart = ['Install and Restart', '安装并重启', 'Stop tasks and update', '停止任务并更新']
    if (!restart.includes(await click([...restart, 'Download update', '下载更新']))) await click(restart)
    await waitFor(() => application.evaluate(() => globalThis.dshPackagedUpdateProbe.launches.length), 'packaged NSIS launch')
    const [launch, quitRequests] = await application.evaluate(() => new Promise(resolve => setImmediate(() => {
      const probe = globalThis.dshPackagedUpdateProbe
      resolve([probe.launches[0], probe.quitRequests])
    })))
    assert.equal(quitRequests, 0, 'Packaged app requested quit before NSIS acknowledged launch')
    assert.equal(launch.command, launch.installer)
    assert.deepEqual(launch.args, ['--updated', '/S', '--force-run'])
    const cached = relative(root, launch.installer)
    assert.ok(cached && !cached.startsWith('..') && !isAbsolute(cached), 'Packaged installer must remain within temporary storage')
    await application.evaluate(() => {
      globalThis.dshPackagedUpdateProbe.fail(Object.assign(new Error('Packaged NSIS launch failed'), { code: 'EIO' }))
    })
    const retry = ['Retry installation', '重试安装']
    await click(retry)
    await click(restart)
    await waitFor(() => application.evaluate(() => globalThis.dshPackagedUpdateProbe.launches.length === 2), 'packaged NSIS retry')
    const retried = await application.evaluate(() => new Promise(resolve => setImmediate(() => {
      const probe = globalThis.dshPackagedUpdateProbe
      resolve({ launch: probe.launches[1], quitRequests: probe.quitRequests })
    })))
    assert.deepEqual(retried, { launch, quitRequests: 0 })
    await application.evaluate(() => {
      globalThis.dshPackagedUpdateProbe.fail(Object.assign(new Error('Packaged NSIS retry failed'), { code: 'EIO' }))
    })
    await click(['Later', '稍后'], retry)
    assert.deepEqual(await application.evaluate(() => {
      const probe = globalThis.dshPackagedUpdateProbe
      return { launches: probe.launches.length, quitRequests: probe.quitRequests }
    }), { launches: 2, quitRequests: 0 })
  } finally {
    try {
      if (application !== undefined) {
        try {
          if (application.process().exitCode === null) {
            await application.evaluate(() => globalThis.dshPackagedUpdateProbe?.restore())
          }
        } finally {
          await closeApplication(application)
        }
      }
    } finally {
      await writeFile(config, originalConfig)
    }
  }
}
