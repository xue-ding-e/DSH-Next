import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppAdapter } from 'electron-updater/out/AppAdapter.js'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js'
import { afterEach, expect, it, vi } from 'vitest'
import { restoreCachedNsisUpdate } from '../src/updates/electron-updater/ready-cache.ts'

const bytes = Buffer.from('test NSIS installer payload')
const sha512 = createHash('sha512').update(bytes).digest('base64')
const publisher = 'CN=DSH Test Publisher'
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

class TestNsisUpdater extends NsisUpdater {
  readonly launch = vi.fn(async (_file: string, _args?: string[]) => true)

  get preparedInstaller(): string | null { return this.installerPath }

  retryFailedHandoff(): void { this.quitAndInstallCalled = false }

  protected override spawnLog(file: string, args?: string[]): Promise<boolean> {
    return this.launch(file, args)
  }
}

async function fixture(options: {
  root?: string
  unsigned?: boolean
  size?: number
  fileName?: string
  url?: string
  digest?: string
} = {}) {
  let root = options.root
  if (root === undefined) {
    root = await mkdtemp(join(tmpdir(), 'dsh-ready-cache-'))
    roots.push(root)
  }
  const app: AppAdapter = {
    version: '1.0.0',
    name: 'dsh-test',
    isPackaged: true,
    appUpdateConfigPath: join(root, 'app-update.yml'),
    userDataPath: root,
    baseCachePath: root,
    whenReady: async () => {},
    relaunch: vi.fn(),
    quit: vi.fn(),
    onQuit: vi.fn(),
  }
  await writeFile(app.appUpdateConfigPath, [
    'updaterCacheDirName: test-updater',
    ...(options.unsigned ? [] : ['publisherName:', '  - ' + publisher]),
  ].join('\n'))
  const updater = new TestNsisUpdater(undefined, app)
  updater.logger = null
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.disableDifferentialDownload = true
  const verify = vi.fn<(names: string[], path: string) => Promise<string | null>>().mockResolvedValue(null)
  updater.verifyUpdateCodeSignature = verify
  const release = { version: '1.1.0', fileName: options.fileName ?? 'installer.exe', size: options.size ?? bytes.length }
  const executor = {
    request: vi.fn(async () => [
      'version: ' + release.version,
      'files:',
      '  - url: ' + (options.url ?? encodeURIComponent(release.fileName)),
      '    sha512: ' + (options.digest ?? sha512),
      '    size: ' + String(release.size),
    ].join('\n')),
    download: vi.fn(async (_url: URL, destination: string) => {
      await writeFile(destination, bytes)
      return destination
    }),
  }
  // The real generic provider and NSIS downloader share this transport.
  const transportOwner = updater as object as { httpExecutor: typeof executor }
  transportOwner.httpExecutor = executor
  updater.setFeedURL('https://releases.example.test/dsh/')
  const checked = await updater.checkForUpdates()
  if (!checked?.isUpdateAvailable) throw new Error('Fixture did not confirm a release')
  const cache = join(root, 'test-updater')
  const pending = join(cache, 'pending')
  return {
    root, cache, pending, record: join(pending, 'update-info.json'), file: join(pending, release.fileName),
    updater, verify, executor, info: checked.updateInfo, release,
  }
}

it('recovers the record written by a previous updater and hands the installer to native NSIS', async () => {
  const fileName = 'dsh-next 1.1.0-rc.1-win-x64.exe'
  const previous = await fixture({ fileName })
  expect(await previous.updater.downloadUpdate()).toEqual([previous.file])
  const previousRecord = await readFile(previous.record, 'utf8')
  expect(JSON.parse(previousRecord)).toEqual({ fileName, sha512, isAdminRightsRequired: false })
  const f = await fixture({ root: previous.root, fileName, url: '../releases/rc.1/' + encodeURIComponent(fileName) })
  const downloaded = vi.fn()
  f.updater.on('update-downloaded', downloaded)

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(true)

  expect(f.executor.request).toHaveBeenCalledOnce()
  expect(f.executor.download).not.toHaveBeenCalled()
  expect(f.verify).toHaveBeenCalledExactlyOnceWith([publisher], previous.file)
  expect(downloaded).toHaveBeenCalledExactlyOnceWith({ ...f.info, downloadedFile: previous.file })
  expect(await readFile(f.record, 'utf8')).toBe(previousRecord)
  expect(f.updater.install(true, true)).toBe(true)
  expect(f.updater.launch).toHaveBeenCalledExactlyOnceWith(previous.file, ['--updated', '/S', '--force-run'])
})

it('revokes a completion record for a different EXE name with the same digest', async () => {
  const previous = await fixture()
  await previous.updater.downloadUpdate()
  const f = await fixture({ root: previous.root, fileName: 'another.exe' })

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(false)

  expect(await readFile(previous.file)).toEqual(bytes)
  expect(f.updater.preparedInstaller).toBeNull()
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(f.updater.downloadUpdate()).resolves.toEqual([f.file])
  expect(f.executor.download).toHaveBeenCalledOnce()
})

it('restores an installer whose SHA-512 in the confirmed feed is hexadecimal', async () => {
  const digest = createHash('sha512').update(bytes).digest('hex')
  const previous = await fixture({ digest })
  await previous.updater.downloadUpdate()
  const f = await fixture({ root: previous.root, digest })

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(true)

  expect(f.updater.preparedInstaller).toBe(f.file)
  expect(f.verify).toHaveBeenCalledOnce()
  expect(f.executor.download).not.toHaveBeenCalled()
})

it('preserves a partial download on a cache miss and starts no download', async () => {
  const f = await fixture()
  await mkdir(f.pending, { recursive: true })
  const partial = join(f.pending, 'partial')
  await writeFile(partial, 'resumable')

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(false)

  expect(await readFile(partial, 'utf8')).toBe('resumable')
  expect(f.updater.preparedInstaller).toBeNull()
  expect(f.executor.download).not.toHaveBeenCalled()
  expect(f.verify).not.toHaveBeenCalled()
})

it.each(['missing', 'truncated', 'same-size corruption'])('allows a freshly authorized download after %s', async (damage) => {
  const f = await fixture()
  await f.updater.downloadUpdate()
  if (damage === 'missing') await unlink(f.file)
  else await writeFile(f.file, Buffer.alloc(damage === 'truncated' ? bytes.length - 1 : bytes.length))
  f.executor.download.mockClear()
  f.verify.mockClear()
  const partial = join(f.pending, 'partial')
  await writeFile(partial, 'resumable')
  const downloaded = vi.fn()
  f.updater.on('update-downloaded', downloaded)

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(false)

  expect(f.updater.preparedInstaller).toBeNull()
  expect(downloaded).not.toHaveBeenCalled()
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(partial, 'utf8')).toBe('resumable')
  await expect(f.updater.downloadUpdate()).resolves.toEqual([f.file])
  expect(f.executor.download).toHaveBeenCalledOnce()
  expect(f.verify).toHaveBeenCalledOnce()
  expect(downloaded).toHaveBeenCalledOnce()
})

it('rejects a matching digest with a different published file size', async () => {
  const previous = await fixture()
  await previous.updater.downloadUpdate()
  const f = await fixture({ root: previous.root, size: bytes.length + 1 })

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(false)

  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('invalidates a hash-matching installer rejected by the configured publisher check', async () => {
  const previous = await fixture()
  await previous.updater.downloadUpdate()
  const f = await fixture({ root: previous.root })
  f.verify.mockResolvedValueOnce('unexpected publisher')

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).rejects.toMatchObject({
    code: 'DESKTOP_UPDATE_CACHE_INVALID_SIGNATURE',
  })

  expect(f.verify).toHaveBeenCalledExactlyOnceWith([publisher], f.file)
  expect(f.updater.preparedInstaller).toBeNull()
  expect(f.executor.download).not.toHaveBeenCalled()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(f.updater.downloadUpdate()).resolves.toEqual([f.file])
  expect(f.executor.download).toHaveBeenCalledOnce()
})

it('keeps verification errors distinct from a rejected publisher and revokes the completion record', async () => {
  const f = await fixture()
  await f.updater.downloadUpdate()
  const failure = new Error('verifier unavailable')
  f.verify.mockRejectedValueOnce(failure)

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).rejects.toMatchObject({
    code: 'DESKTOP_UPDATE_CACHE_SIGNATURE_CHECK',
    cause: failure,
  })

  expect(f.updater.preparedInstaller).toBeNull()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('uses the normal unsigned NSIS policy and takes elevation from the feed', async () => {
  const previous = await fixture({ unsigned: true })
  await previous.updater.downloadUpdate()
  await writeFile(previous.record, JSON.stringify({ fileName: 'installer.exe', sha512, isAdminRightsRequired: true }))
  const f = await fixture({ root: previous.root, unsigned: true })

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(true)

  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
  expect(f.updater.install(true, true)).toBe(true)
  expect(f.updater.launch).toHaveBeenCalledExactlyOnceWith(f.file, ['--updated', '/S', '--force-run'])
})

it('requires the active check object and a strictly newer version', async () => {
  const f = await fixture()
  await f.updater.downloadUpdate()
  expect(await restoreCachedNsisUpdate(f.updater, { ...f.info })).toBe(false)

  f.updater.allowDowngrade = true
  f.release.version = '0.9.0'
  const older = await f.updater.checkForUpdates()
  expect(older?.isUpdateAvailable).toBe(true)
  if (older === null) throw new Error('Fixture did not return downgraded release metadata')
  f.verify.mockClear()

  expect(await restoreCachedNsisUpdate(f.updater, f.info)).toBe(false)
  expect(await restoreCachedNsisUpdate(f.updater, older.updateInfo)).toBe(false)
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).toHaveBeenCalledOnce()
})

it('keeps a completed cache for a different feed digest until another download is authorized', async () => {
  const f = await fixture()
  await mkdir(f.pending, { recursive: true })
  const record = JSON.stringify({ fileName: 'installer.exe', sha512: 'previous release' })
  await writeFile(f.record, record)

  expect(await restoreCachedNsisUpdate(f.updater, f.info)).toBe(false)

  expect(await readFile(f.record, 'utf8')).toBe(record)
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
})

it('rejects a legacy record that names an installer outside pending', async () => {
  const f = await fixture()
  await mkdir(f.pending, { recursive: true })
  const outside = join(f.cache, 'outside.exe')
  await writeFile(outside, bytes)
  await writeFile(f.record, JSON.stringify({ fileName: '../outside.exe', sha512 }))

  expect(await restoreCachedNsisUpdate(f.updater, f.info)).toBe(false)

  expect(await readFile(outside)).toEqual(bytes)
  expect(f.updater.preparedInstaller).toBeNull()
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.executor.download).not.toHaveBeenCalled()
  await expect(readFile(f.record)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('leaves a redirected pending directory untouched', async () => {
  const f = await fixture()
  const outside = join(f.root, 'other-directory')
  await mkdir(f.cache)
  await mkdir(outside)
  await writeFile(join(outside, 'update-info.json'), 'sentinel')
  await symlink(outside, f.pending, process.platform === 'win32' ? 'junction' : 'dir')

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).rejects.toMatchObject({
    code: 'DESKTOP_UPDATE_CACHE_DIRECTORY',
  })

  expect(await readFile(join(outside, 'update-info.json'), 'utf8')).toBe('sentinel')
  expect(f.executor.download).not.toHaveBeenCalled()
})

it('revalidates the cached file for a retry after a failed native handoff', async () => {
  const f = await fixture()
  await f.updater.downloadUpdate()
  const failure = Object.assign(new Error('installer could not start'), { code: 'EPERM' })
  f.updater.launch.mockRejectedValueOnce(failure)
  const errored = once(f.updater, 'error')
  expect(f.updater.install(true, true)).toBe(true)
  expect(await errored).toContain(failure)

  await expect(restoreCachedNsisUpdate(f.updater, f.info)).rejects.toMatchObject({ code: 'DESKTOP_UPDATE_CACHE_BUSY' })
  f.updater.retryFailedHandoff()
  f.verify.mockClear()
  await expect(restoreCachedNsisUpdate(f.updater, f.info)).resolves.toBe(true)

  expect(f.verify).toHaveBeenCalledExactlyOnceWith([publisher], f.file)
  expect(f.executor.download).toHaveBeenCalledOnce()
  expect(f.updater.install(true, true)).toBe(true)
  expect(f.updater.launch).toHaveBeenCalledTimes(2)
})
