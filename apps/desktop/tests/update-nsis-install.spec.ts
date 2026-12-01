import { join, resolve } from 'node:path'
import type { AppAdapter } from 'electron-updater/out/AppAdapter.js'
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper.js'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { launchCachedNsisUpdate, NSIS_INSTALL_QUIT_FAILED } from '../src/updates/electron-updater/nsis-install.ts'

const { notify } = vi.hoisted(() => ({ notify: vi.fn<(event: string) => boolean>() }))
vi.mock('electron', () => ({ autoUpdater: { emit: notify } }))
beforeEach(() => { notify.mockReset().mockReturnValue(true) })

const updateArgs = ['--updated', '/S', '--force-run']
const cacheDirectory = resolve('test updater cache')
const fileName = 'test installer.exe'

class TestNsisUpdater extends NsisUpdater {
  readonly launch = vi.fn<(file: string, args?: string[]) => Promise<boolean>>().mockResolvedValue(true)

  get preparedInstaller(): string | null { return this.installerPath }

  async prepareInstaller(options: { admin?: boolean; installer?: string; packageFile?: string }): Promise<void> {
    const helper = new DownloadedUpdateHelper(cacheDirectory)
    const fileInfo = { url: fileName, sha512: 'test-digest', isAdminRightsRequired: options.admin ?? false }
    const info = {
      version: '1.1.0',
      files: [fileInfo],
      releaseDate: '2026-12-01T00:00:00.000Z',
      path: fileName,
      sha512: fileInfo.sha512,
    }
    await helper.setDownloadedFile(
      options.installer ?? join(helper.cacheDirForPendingUpdate, fileName),
      options.packageFile ?? null,
      info,
      { info: fileInfo, url: new URL('https://releases.example.test/test-installer.exe') },
      fileName,
      false,
    )
    this.downloadedUpdateHelper = helper
  }

  protected override spawnLog(file: string, args?: string[]): Promise<boolean> {
    return this.launch(file, args)
  }
}

async function fixture(options: { admin?: boolean; installer?: string; packageFile?: string; unprepared?: boolean } = {}) {
  const quit = vi.fn<() => void>()
  const app: AppAdapter = {
    version: '1.0.0',
    name: 'test-updater',
    isPackaged: true,
    appUpdateConfigPath: join(cacheDirectory, 'app-update.yml'),
    baseCachePath: cacheDirectory,
    userDataPath: cacheDirectory,
    whenReady: async () => {},
    quit,
    relaunch: vi.fn(),
    onQuit: vi.fn(),
  }
  const updater = new TestNsisUpdater(undefined, app)
  if (!options.unprepared) await updater.prepareInstaller(options)
  return { updater, quit, installer: join(cacheDirectory, 'pending', fileName) }
}

function elevationHelper(): string {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  const resources = resolve('test Electron resources')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
  onTestFinished(() => {
    if (descriptor === undefined) Reflect.deleteProperty(process, 'resourcesPath')
    else Object.defineProperty(process, 'resourcesPath', descriptor)
  })
  return join(resources, 'elevate.exe')
}

it('waits for the Windows process before notifying and quitting through the updater AppAdapter', async () => {
  const f = await fixture()
  const installDirectory = resolve('custom install directory')
  f.updater.installDirectory = installDirectory
  const launched = Promise.withResolvers<boolean>()
  f.updater.launch.mockReturnValueOnce(launched.promise)
  const installing = launchCachedNsisUpdate(f.updater)
  onTestFinished(async () => {
    launched.resolve(true)
    await installing
  })

  expect(f.updater.launch).toHaveBeenCalledExactlyOnceWith(f.installer, [...updateArgs, '/D=' + installDirectory])
  expect(notify).not.toHaveBeenCalled()
  expect(f.quit).not.toHaveBeenCalled()
  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_NSIS_HANDOFF_ACTIVE' })
  launched.resolve(true)
  await installing

  expect(notify).toHaveBeenCalledExactlyOnceWith('before-quit-for-update')
  expect(f.quit).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledBefore(f.quit)
  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_NSIS_HANDOFF_ACTIVE' })
  expect(f.updater.launch).toHaveBeenCalledOnce()
})

it.each(['reject', 'throw', 'report no spawn'])('allows retry with the same installer when the launch can %s', async (failureMode) => {
  const f = await fixture()
  const error = Object.assign(new Error('installer could not start'), { code: 'ENOENT' })
  if (failureMode === 'reject') f.updater.launch.mockRejectedValueOnce(error)
  else if (failureMode === 'throw') f.updater.launch.mockImplementationOnce(() => { throw error })
  else f.updater.launch.mockResolvedValueOnce(false)

  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({
    code: 'DESKTOP_UPDATE_NSIS_LAUNCH_FAILED',
    ...(failureMode === 'report no spawn' ? {} : { cause: error }),
  })

  expect(f.updater.launch).toHaveBeenCalledExactlyOnceWith(f.installer, updateArgs)
  expect(f.updater.preparedInstaller).toBe(f.installer)
  expect(notify).not.toHaveBeenCalled()
  expect(f.quit).not.toHaveBeenCalled()
  await expect(launchCachedNsisUpdate(f.updater)).resolves.toBeUndefined()
  expect(f.updater.launch).toHaveBeenNthCalledWith(2, f.installer, updateArgs)
  expect(f.quit).toHaveBeenCalledOnce()
})

it('uses the bundled elevation helper when the download requires administrator rights', async () => {
  const elevate = elevationHelper()
  const f = await fixture({ admin: true })
  const installDirectory = resolve('custom install directory')
  f.updater.installDirectory = installDirectory

  await launchCachedNsisUpdate(f.updater)

  expect(f.updater.launch).toHaveBeenCalledExactlyOnceWith(elevate, [f.installer, ...updateArgs, '/D=' + installDirectory])
  expect(notify).toHaveBeenCalledExactlyOnceWith('before-quit-for-update')
  expect(f.quit).toHaveBeenCalledOnce()
})

it.each(['EACCES', 'UNKNOWN'])('waits for elevated launch after a direct %s failure', async (code) => {
  const elevate = elevationHelper()
  const f = await fixture()
  const elevated = Promise.withResolvers<boolean>()
  const requested = Promise.withResolvers<undefined>()
  f.updater.launch.mockRejectedValueOnce(Object.assign(new Error('requires elevation'), { code }))
  f.updater.launch.mockImplementationOnce(() => {
    requested.resolve(undefined)
    return elevated.promise
  })
  const installing = launchCachedNsisUpdate(f.updater)
  onTestFinished(async () => {
    elevated.resolve(true)
    await installing
  })
  await Promise.race([requested.promise, installing])

  expect(f.updater.launch.mock.calls).toEqual([[f.installer, updateArgs], [elevate, [f.installer, ...updateArgs]]])
  expect(notify).not.toHaveBeenCalled()
  expect(f.quit).not.toHaveBeenCalled()
  elevated.resolve(true)
  await installing

  expect(notify).toHaveBeenCalledExactlyOnceWith('before-quit-for-update')
  expect(f.quit).toHaveBeenCalledOnce()
})

it('leaves Electron open and the installer retryable if elevation fails', async () => {
  const elevate = elevationHelper()
  const f = await fixture()
  const denied = Object.assign(new Error('elevation request denied'), { code: 'EACCES' })
  f.updater.launch.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)

  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_NSIS_LAUNCH_FAILED', cause: denied })

  expect(f.updater.launch.mock.calls).toEqual([[f.installer, updateArgs], [elevate, [f.installer, ...updateArgs]]])
  expect(notify).not.toHaveBeenCalled()
  expect(f.quit).not.toHaveBeenCalled()
  expect(f.updater.preparedInstaller).toBe(f.installer)
  await expect(launchCachedNsisUpdate(f.updater)).resolves.toBeUndefined()
  expect(f.updater.launch).toHaveBeenNthCalledWith(3, f.installer, updateArgs)
})

it.each(['notification', 'quit'])('retains the handoff if %s fails after the process starts', async (point) => {
  const f = await fixture()
  const error = new Error(point + ' failed')
  if (point === 'notification') notify.mockImplementationOnce(() => { throw error })
  else f.quit.mockImplementationOnce(() => { throw error })

  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: NSIS_INSTALL_QUIT_FAILED, cause: error })

  expect(notify).toHaveBeenCalledExactlyOnceWith('before-quit-for-update')
  expect(f.quit).toHaveBeenCalledOnce()
  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_NSIS_HANDOFF_ACTIVE' })
  expect(f.updater.launch).toHaveBeenCalledOnce()
})

it.each([
  ['missing', { unprepared: true }],
  ['web', { packageFile: join(cacheDirectory, 'pending', 'package.7z') }],
  ['outside', { installer: join(cacheDirectory, fileName) }],
] as const)('refuses a %s installer before launching', async (_description, options) => {
  const f = await fixture(options)

  await expect(launchCachedNsisUpdate(f.updater)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_NSIS_NOT_READY' })
  expect(f.updater.launch).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
  expect(f.quit).not.toHaveBeenCalled()
})
