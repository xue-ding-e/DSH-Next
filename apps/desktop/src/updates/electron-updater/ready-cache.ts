/** Restores verified full NSIS installers from electron-updater's pending cache. */
import { createHash } from 'node:crypto'
import { createReadStream, type BigIntStats } from 'node:fs'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { AppUpdater, ResolvedUpdateFileInfo, UpdateInfo } from 'electron-updater'
import type { UpdateInfoAndProvider } from 'electron-updater/out/AppUpdater.js'
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper.js'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js'
import { findFile } from 'electron-updater/out/providers/Provider.js'
import { gt, parse } from 'semver'

/** Private members of electron-updater 6.8.9 used by the NSIS preparation path. */
interface NsisCacheOwner {
  readonly updateInfoAndProvider: UpdateInfoAndProvider | null
  readonly downloadPromise: Promise<string[]> | null
  readonly quitAndInstallCalled: boolean
  downloadedUpdateHelper: DownloadedUpdateHelper | null
  getOrCreateDownloadHelper(): Promise<DownloadedUpdateHelper>
  verifySignature(file: string): Promise<string | null>
  dispatchUpdateDownloaded(info: UpdateInfo & { downloadedFile: string }): void
}

type Inspection =
  | { kind: 'miss' | 'invalid' }
  | { kind: 'signature-failed'; error: HarnessError }
  | { kind: 'verified'; file: string }

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function cacheStat(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((error: unknown) => {
    if (isMissing(error)) return undefined
    throw error
  })
}

function isInstallerName(name: unknown): name is string {
  return typeof name === 'string' && /\.exe$/iu.test(name)
    && !/[<>:"/\\|?*\p{Cc}]/u.test(name)
    && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *\./iu.test(name)
}

async function inspectCache(
  owner: NsisCacheOwner,
  helper: DownloadedUpdateHelper,
  recordPath: string,
  fileInfo: ResolvedUpdateFileInfo,
  fileName: string,
  encoding: 'base64' | 'hex',
): Promise<Inspection> {
  for (const directory of [helper.cacheDir, helper.cacheDirForPendingUpdate]) {
    const stat = await cacheStat(directory)
    if (stat === undefined) return { kind: 'miss' }
    if (!stat.isDirectory()) throw new HarnessError('Windows update cache requires a local directory', 'DESKTOP_UPDATE_CACHE_DIRECTORY')
  }

  const recordStat = await cacheStat(recordPath)
  if (recordStat === undefined) return { kind: 'miss' }
  if (!recordStat.isFile()) return { kind: 'invalid' }

  let record: unknown
  try {
    record = JSON.parse((await readFile(recordPath, 'utf8')).replace(/^\uFEFF/u, ''))
  } catch (error) {
    if (isMissing(error)) return { kind: 'miss' }
    if (error instanceof SyntaxError) return { kind: 'invalid' }
    throw error
  }
  if (typeof record !== 'object' || record === null || !('sha512' in record) || typeof record.sha512 !== 'string'
    || !('fileName' in record) || !isInstallerName(record.fileName)) return { kind: 'invalid' }
  if (record.sha512 !== fileInfo.info.sha512) return { kind: 'miss' }

  if (record.fileName !== fileName) return { kind: 'invalid' }

  const file = join(helper.cacheDirForPendingUpdate, fileName)
  const before = await cacheStat(file)
  if (before === undefined || !before.isFile() || before.size === 0n) return { kind: 'invalid' }
  const expectedSize = fileInfo.info.size
  if (expectedSize !== undefined && before.size !== BigInt(expectedSize)) return { kind: 'invalid' }

  const hash = createHash('sha512')
  try {
    const stream: AsyncIterable<Buffer> = createReadStream(file, { highWaterMark: 1024 * 1024 })
    for await (const chunk of stream) hash.update(chunk)
  } catch (error) {
    if (isMissing(error)) return { kind: 'invalid' }
    throw error
  }
  if (hash.digest(encoding) !== fileInfo.info.sha512) return { kind: 'invalid' }

  let signatureFailure: string | null
  try {
    signatureFailure = await owner.verifySignature(file)
  } catch (error) {
    return {
      kind: 'signature-failed',
      error: new HarnessError('Could not verify the cached Windows installer', 'DESKTOP_UPDATE_CACHE_SIGNATURE_CHECK', { cause: error }),
    }
  }
  const after = await cacheStat(file)
  if (after === undefined || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    return { kind: 'invalid' }
  }
  if (signatureFailure !== null) {
    return {
      kind: 'signature-failed',
      error: new HarnessError('Windows update cache failed publisher verification', 'DESKTOP_UPDATE_CACHE_INVALID_SIGNATURE',
        { cause: new Error(signatureFailure) }),
    }
  }
  return { kind: 'verified', file }
}

/**
 * Prepare the full NSIS installer for the current feed result and emit the normal downloaded event.
 * The coordinator serializes this with checks, downloads, channel changes, and installation.
 * Reuse this before handing off to quitAndInstall, including on retry after a failed handoff has settled.
 * @param updater - Process-owned updater with automatic download and installation disabled.
 * @param info - The exact updateInfo returned by this updater's successful, accepted feed check.
 * @returns True once the installer is ready. On a miss, the caller can explicitly authorize download.
 * @throws If the updater is busy, the cache cannot be inspected or invalidated, or signature verification rejects.
 */
export async function restoreCachedNsisUpdate(updater: AppUpdater, info: UpdateInfo): Promise<boolean> {
  if (!(updater instanceof NsisUpdater)) return false
  const owner = updater as object as NsisCacheOwner
  const target = owner.updateInfoAndProvider
  if (target?.info !== info) return false
  const version = parse(info.version)
  if (version === null || !gt(version.version, updater.currentVersion.version)) return false

  const isIdle = (): boolean => !updater.autoDownload && !updater.autoInstallOnAppQuit
    && owner.downloadPromise === null && !owner.quitAndInstallCalled
  if (!isIdle()) throw new HarnessError('Windows update cache requires an idle manual updater', 'DESKTOP_UPDATE_CACHE_BUSY')

  const fileInfo = findFile(target.provider.resolveFiles(info), 'exe')
  if (fileInfo == null || fileInfo.packageInfo != null) return false
  // AppUpdater.executeDownload derives the pending name from the decoded, resolved URL.
  const urlPath = decodeURIComponent(fileInfo.url.pathname)
  const fileName = basename(/\.exe$/iu.test(urlPath) ? urlPath : fileInfo.info.url)
  if (!isInstallerName(fileName)) return false
  const digest = fileInfo.info.sha512
  const encoding = /^[0-9a-f]{128}$/u.test(digest) ? 'hex' : 'base64'
  if (encoding === 'base64' && !/^[A-Za-z0-9+/]{86}==$/u.test(digest)) return false
  const size = fileInfo.info.size
  if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) return false

  const channel = updater.channel
  let helper = await owner.getOrCreateDownloadHelper()
  const recordPath = join(helper.cacheDirForPendingUpdate, 'update-info.json')
  const ownsCache = (): boolean => owner.updateInfoAndProvider === target && updater.channel === channel
    && owner.downloadedUpdateHelper === helper && isIdle()
  const forgetInstaller = (): void => {
    // A fresh helper keeps the cache directory while revoking the same-process existence-only fast path.
    if (helper.file !== null || helper.downloadedFileInfo !== null) {
      owner.downloadedUpdateHelper = new DownloadedUpdateHelper(helper.cacheDir)
    }
  }

  try {
    const cached = await inspectCache(owner, helper, recordPath, fileInfo, fileName, encoding)
    if (!ownsCache()) return false
    if (cached.kind === 'verified') {
      const ready = new DownloadedUpdateHelper(helper.cacheDir)
      await ready.setDownloadedFile(cached.file, null, info, fileInfo, fileName, false)
      if (!ownsCache()) return false
      owner.downloadedUpdateHelper = ready
      helper = ready
      owner.dispatchUpdateDownloaded({ ...info, downloadedFile: cached.file })
      return true
    }

    forgetInstaller()
    if (cached.kind !== 'miss') {
      // Revoke the completion record without clearing pending files used by an authorized retry.
      await unlink(recordPath).catch((error: unknown) => {
        if (!isMissing(error)) throw error
      })
    }
    if (cached.kind === 'signature-failed') throw cached.error
    return false
  } catch (error) {
    if (ownsCache()) forgetInstaller()
    if (error instanceof HarnessError) throw error
    throw new HarnessError('Could not prepare the cached Windows update', 'DESKTOP_UPDATE_CACHE_IO', { cause: error })
  }
}
