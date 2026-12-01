/** Exercise the freshly packaged Next updater through the application and its own ASAR dependencies. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { access, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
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

async function journalEvents(directory) {
  const files = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const batches = await Promise.all(files.map(async file => {
    const text = await readFile(join(directory, file), 'utf8')
    // Ignore a final line that the app is still flushing.
    return text.split('\n').slice(0, -1).map(line => JSON.parse(line))
  }))
  return batches.flat()
}

async function closeApplication(application) {
  const child = application.process()
  if (child.exitCode !== null || child.signalCode !== null) return
  let timer
  try {
    await Promise.race([application.close(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Packaged Next did not quit')), 20_000)
    })])
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      await promisify(execFile)(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 })
      await exited
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function printDiagnostics(application, journal, stage) {
  const child = application?.process()
  let observed
  let timer
  try {
    if (child?.exitCode === null && child.signalCode === null) {
      observed = await Promise.race([application.evaluate(async ({ BrowserWindow, webContents, app }) => {
        const windows = BrowserWindow.getAllWindows().slice(0, 5).map(window => ({
          id: window.id, url: window.webContents.getURL().split('?')[0],
          visible: window.isVisible(), minimized: window.isMinimized(),
        }))
        const dialogs = await Promise.all(webContents.getAllWebContents()
          .filter(view => view.getURL() === 'dsh-app://shell/update-dialog.html').slice(0, 3).map(view =>
            view.executeJavaScript(`(() => {
              const text = id => document.getElementById(id)?.textContent.trim().slice(0, 240)
              return { locale: document.documentElement.lang, title: text('title'), message: text('message'),
                detail: text('detail'), technical: text('technical-details-content'),
                buttons: [...document.querySelectorAll('#actions button')].slice(0, 5).map(item => ({
                  label: item.textContent.trim().slice(0, 100), enabled: !item.disabled,
                })) }
            })()`).catch(error => ({ error: String(error).slice(0, 200) }))))
        const probe = globalThis.dshPackagedUpdateProbe
        return { pid: process.pid, locale: app.getLocale(), windows, dialogs,
          launches: probe?.launches.length, quitRequests: probe?.quitRequests, cache: await probe?.cache() }
      }), new Promise(resolve => {
        timer = setTimeout(() => resolve({ error: 'Electron observation timed out' }), 2500)
      })])
    }
  } catch (error) {
    observed = { error: String(error).slice(0, 240) }
  } finally {
    clearTimeout(timer)
  }
  const events = await journalEvents(journal).catch(error => [{ error: String(error).slice(0, 240) }])
  console.error('PACKAGED_UPDATE_DIAGNOSTIC ' + JSON.stringify({ stage,
    child: { pid: child?.pid, exitCode: child?.exitCode, signalCode: child?.signalCode },
    journal: events.slice(-10), observed }))
}

async function visibleStartupWindow(application) {
  for (const page of application.windows()) {
    const url = page.url()
    const welcome = url.startsWith('file:') && new URL(url).pathname.endsWith('/welcome.html')
    if (!welcome && !url.startsWith('dsh-app://app/')) continue
    const window = await application.browserWindow(page)
    try {
      if (await window.evaluate(owner => owner.isVisible() && !owner.isMinimized())) return { page, welcome }
    } finally {
      await window.dispose()
    }
  }
}

/**
 * Confirm that a cached-install failure stays recoverable through the packaged Next entry.
 * @param {string} root - Private temporary profile, cache, and loopback feed configuration.
 * @param {string} version - Expected version of the current packaged executable.
 * @param {string} [localCopy] - Staged win-unpacked directory with a local protocol registration fixture.
 * @returns {Promise<void>} Resolves after the packaged application retries the same installer.
 */
export async function qualifyPackagedRetry(root, version, localCopy) {
  const folder = localCopy ?? fileURLToPath(new URL(
    '../../../.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/', import.meta.url))
  const executable = await realpath(join(folder, 'DSH Next.exe'))
  const resources = join(dirname(executable), 'resources')
  const config = join(resources, 'app-update.yml')
  const journal = join(root, 'journal')
  await access(join(resources, 'runtime', 'cli', 'bin', 'dsh-next.cmd'))
  const originalConfig = await readFile(config)
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemRoot|SystemDrive|WINDIR|ComSpec|Path|PATHEXT)$/iu.test(name)))
  const requireWeb = createRequire(new URL('../../../../web/package.json', import.meta.url))
  const { _electron } = requireWeb('playwright')
  let application
  let stage = 'launch'
  try {
    const home = join(root, 'user-profile')
    const temp = join(root, 'temp')
    await Promise.all([mkdir(join(home, 'AppData', 'Roaming'), { recursive: true }), mkdir(temp)])
    await writeFile(config, await readFile(join(root, 'app-update.yml')))
    application = await _electron.launch({
      executablePath: executable,
      cwd: dirname(executable),
      args: [
        '--user-data-dir=' + join(root, 'electron'), '--disable-background-networking', '--disable-component-update',
        '--no-proxy-server', '--lang=en-US',
      ],
      env: { ...environment, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: root,
        TEMP: temp, TMP: temp,
        DSH_NEXT_HOME: join(root, 'next-home'), DSH_HOME: join(root, 'upstream-home'),
        DSH_TELEMETRY_DISABLED: '1', DSH_DESKTOP_UPDATE_JOURNAL_DIR: journal },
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
      probe.cache = async () => {
        const file = updater.installerPath
        if (typeof file !== 'string') return { installer: file }
        return { installer: requireApp('node:path').basename(file),
          bytes: await requireApp('node:fs/promises').stat(file).then(stat => stat.size, error => error.code) }
      }
      globalThis.dshPackagedUpdateProbe = probe
      return { executable: process.execPath, version: app.getVersion(), packaged: app.isPackaged, pid: process.pid,
        protocolGuard: Array.isArray(globalThis.dshQualificationProtocolRegistrations),
        cliEntry: requireApp('node:fs').existsSync(app.getAppPath() + '/lib/next-cli-entry.js') }
    })
    assert.equal(identity.executable.toLowerCase(), executable.toLowerCase())
    assert.equal(identity.version, version)
    assert.equal(identity.packaged, true)
    assert.equal(identity.cliEntry, true)
    if (localCopy !== undefined) assert.equal(identity.protocolGuard, true, 'The protocol guard must run before local package startup')

    stage = 'host startup'
    await waitFor(async () => {
      const events = await journalEvents(journal)
      assert.ok(events.every(event => event.pid === identity.pid && event.version === version))
      assert.ok(!events.some(event => event.event === 'workspace-failed'), 'Packaged Host startup failed')
      return events.some(event => event.event === 'workspace-ready')
    }, 'packaged Host readiness')
    if (localCopy !== undefined) {
      assert.deepEqual(await application.evaluate(() => globalThis.dshQualificationProtocolRegistrations), ['dsh-next'])
    }
    stage = 'enter visible Workspace'
    const initial = await waitFor(() => visibleStartupWindow(application), 'visible Welcome or Workspace')
    if (initial.welcome) {
      await initial.page.waitForFunction(() => typeof window.dshWelcome?.skip === 'function', undefined, { timeout: 60_000 })
      await initial.page.evaluate(() => window.dshWelcome.skip())
    }
    const active = await waitFor(async () => {
      const window = await visibleStartupWindow(application)
      return window && !window.welcome && window
    }, 'visible packaged Workspace')
    const workspace = active.page
    await workspace.waitForFunction(() => typeof window.dshDesktop?.updates?.open === 'function', undefined, { timeout: 60_000 })
    const paths = await application.evaluate(({ app }) => ({
      userData: app.getPath('userData'), nextHome: process.env.DSH_HOME, upstreamHome: process.env.DSH_NEXT_UPSTREAM_HOME,
    }))
    assert.equal(await realpath(paths.userData), await realpath(join(root, 'electron')))
    assert.equal(await realpath(paths.nextHome), await realpath(join(root, 'next-home')))
    assert.equal(paths.upstreamHome, join(root, 'upstream-home'))
    console.log('PACKAGED_UPDATE_STARTUP ' + JSON.stringify({ version, pid: identity.pid,
      hostReady: true, skippedWelcome: initial.welcome, workspaceVisible: true }))

    stage = 'download and install confirmation'
    await workspace.evaluate(() => { void window.dshDesktop.updates.open() })
    const buttons = []
    const click = async (labels, requireLabels = []) => {
      const label = await waitFor(() => application.evaluate(({ webContents }, { labels, requireLabels }) => {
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
      buttons.push(label)
      return label
    }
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

    stage = 'retry confirmation'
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
    const result = await application.evaluate(() => {
      const probe = globalThis.dshPackagedUpdateProbe
      return { launches: probe.launches.length, quitRequests: probe.quitRequests }
    })
    assert.deepEqual(result, { launches: 2, quitRequests: 0 })
    console.log('PACKAGED_UPDATE_RESULT ' + JSON.stringify({ buttons, ...result }))
  } catch (error) {
    await printDiagnostics(application, journal, stage)
    throw error
  } finally {
    try {
      if (application !== undefined) {
        try {
          const child = application.process()
          if (child.exitCode === null && child.signalCode === null) {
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

async function stageLocalCopy(copy, destination, manifest, junctions) {
  const requireDesktop = createRequire(new URL('../../../package.json', import.meta.url))
  const requireBuilder = createRequire(requireDesktop.resolve('app-builder-lib/package.json'))
  const { createPackage } = requireBuilder('@electron/asar')
  const resources = join(destination, 'resources')
  // The local bootstrap preserves the original ASAR and its unpacked companions.
  const original = join(resources, 'qualification-source')
  const bootstrap = join(destination, 'bootstrap')
  await Promise.all([mkdir(original, { recursive: true }), mkdir(bootstrap, { recursive: true })])

  async function mount(source, target, directory) {
    if (directory) {
      await symlink(source, target, 'junction')
      junctions.push(target)
    } else {
      await link(source, target)
    }
  }
  for (const entry of await readdir(copy, { withFileTypes: true })) {
    if (entry.name !== 'resources') await mount(join(copy, entry.name), join(destination, entry.name), entry.isDirectory())
  }
  const copiedResources = join(copy, 'resources')
  for (const entry of await readdir(copiedResources, { withFileTypes: true })) {
    const source = join(copiedResources, entry.name)
    if (entry.name === 'app-update.yml') await copyFile(source, join(resources, entry.name))
    else {
      const parent = entry.name === 'app.asar' || entry.name === 'app.asar.unpacked' ? original : resources
      await mount(source, join(parent, entry.name), entry.isDirectory())
    }
  }
  await writeFile(join(bootstrap, 'package.json'), JSON.stringify({ ...manifest, main: 'updater-retry-local.mjs' }))
  await copyFile(fileURLToPath(new URL('../../fixtures/updater-retry-local.mjs', import.meta.url)), join(bootstrap, 'updater-retry-local.mjs'))
  await createPackage(bootstrap, join(resources, 'app.asar'))
}

if (import.meta.main) {
  const [mode, directory, ...extra] = process.argv.slice(2)
  if (process.platform !== 'win32' || mode !== '--local' || !directory || !isAbsolute(directory) || extra.length > 0) {
    throw new Error('Usage on Windows: node packaged-retry-qualification.mjs --local <absolute disposable win-unpacked directory>')
  }
  const copy = await realpath(directory)
  assert.equal(copy.toLowerCase(), resolve(directory).toLowerCase(), 'Pass the resolved path to the disposable copy')
  assert.equal(basename(copy), 'win-unpacked')
  for (const file of ['DSH Next.exe', 'resources', 'resources/app-update.yml', 'resources/app.asar']) {
    const stat = await lstat(join(copy, file))
    assert.ok(!stat.isSymbolicLink(), file + ' must belong to the disposable copy')
    if (file === 'resources/app-update.yml') assert.equal(stat.nlink, 1, file + ' must be independently writable')
  }
  const { readAsarJson } = await import('app-builder-lib/out/asar/asar.js')
  const manifest = await readAsarJson(join(copy, 'resources', 'app.asar'), 'package.json')
  assert.equal(manifest.name, 'dsh-next-desktop')
  assert.equal(manifest.dshNext?.repositoryId, 1437727533)
  const build = { version: manifest.version, channel: manifest.dshDesktopUpdateChannel }
  assert.match(build.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.match(build.channel, /^[0-9A-Za-z-]+$/)
  const { qualifyWindowsUpdaterRetry } = await import('./retry-qualification.mjs')
  const root = await mkdtemp(join(dirname(copy), 'desktop-packaged-update-'))
  const junctions = []
  const staged = join(root, 'application')
  try {
    await mkdir(join(root, 'electron'))
    await stageLocalCopy(copy, staged, manifest, junctions)
    await qualifyWindowsUpdaterRetry(root, () => qualifyPackagedRetry(root, build.version, staged), build)
  } finally {
    for (const junction of junctions) await unlink(junction)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
