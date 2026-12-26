/** Retains one version-bound installer and stages its verified bytes for NSIS. */
import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { addAbortSignal } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import type { InstallerResponse } from './installer-request.ts'

type DownloadOptions = Parameters<ElectronHttpExecutor['download']>[2]

interface DownloadTarget {
  readonly cacheDirectory: string
  readonly version: string
  readonly digest: string
  readonly size: number | undefined
}

type TransferPlan = { readonly start: number; readonly total: number | undefined }
type TransferResult = 'restart' | { readonly start: number }
type ResponseConsumer = (response: InstallerResponse, signal: AbortSignal, onBytes: () => void) => Promise<TransferResult>
type TransferRequest = (offset: number, consume: ResponseConsumer) => Promise<TransferResult>

/**
 * Normalize the release metadata's SHA-512 for both cache identity and verification.
 * @param value - Digest passed by electron-updater after resolving an installer.
 * @returns A hex-encoded digest when the input encodes exactly 64 bytes.
 */
export function installerSha512(value: string | null | undefined): string | undefined {
  if (value == null) return undefined
  if (/^[0-9a-f]{128}$/.test(value)) return value
  if (value.length !== 88) return undefined
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 64 && bytes.toString('base64') === value ? bytes.toString('hex') : undefined
}

/**
 * Stage a verified installer while retaining a cache path for later retries.
 * The caller serializes downloads and owns the cache directory across application launches.
 * @param destination - Upstream's temporary NSIS installer path.
 * @param target - Cache location and identity sampled from the confirmed release.
 * @param options - Download checks and progress listener from electron-updater.
 * @param signal - Cancels network and file operations. Written bytes remain available to retry.
 * @param request - Opens a full response or a continuation from the selected offset.
 * @returns The upstream destination after verification and exclusive staging.
 */
export async function downloadInstaller(
  destination: string,
  target: DownloadTarget,
  options: DownloadOptions,
  signal: AbortSignal,
  request: TransferRequest,
): Promise<string> {
  const cacheDirectory = target.cacheDirectory
  const fromPending = relative(dirname(destination), cacheDirectory)
  if (fromPending === '' || (!isAbsolute(fromPending) && fromPending !== '..' && !fromPending.startsWith(`..${sep}`))) {
    throw new HarnessError('Desktop installer cache must be outside the updater staging directory', 'DESKTOP_UPDATE_CACHE_DIRECTORY')
  }
  const key = createHash('sha256').update(target.digest).update(target.version).digest('hex')
  const name = `installer-${key}.partial`
  const partial = join(cacheDirectory, name)
  const size = target.size
  const cached = await prepareCache(cacheDirectory, name, signal)
  let offset = cached?.size ?? 0

  if (offset > 0 && (size === undefined || offset === size) && await matchesDigest(partial, target.digest, signal)) {
    reportProgress(options.onProgress, offset, offset, 0, 0)
  } else {
    // A staged or installed file may still have a name for this inode.
    if (cached !== undefined && (cached.nlink > 1 || (size !== undefined && offset >= size))) {
      await unlink(partial)
      offset = 0
    }
    if (offset > 0 && size !== undefined) reportProgress(options.onProgress, size, offset, 0, 0)
    await transferToCache(partial, target, offset, options, signal, request)
  }

  await stageInstaller(partial, destination, target.digest, signal)
  return destination
}

async function stageInstaller(source: string, destination: string, digest: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  try {
    await link(source, destination)
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error
    // Windows libuv maps ERROR_INVALID_FUNCTION from CreateHardLinkW to EISDIR.
    if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(error.code)
      && !(process.platform === 'win32' && error.code === 'EISDIR')) throw error
    await copyInstaller(source, destination, digest, signal)
    return
  }
  if (signal.aborted) {
    await unlink(destination)
    signal.throwIfAborted()
  }
}

async function copyInstaller(source: string, destination: string, digest: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const file = await open(destination, 'wx', 0o600)
  const hash = createHash('sha512')
  try {
    try {
      await pipeline(createReadStream(source), async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          yield chunk
        }
      }, file.createWriteStream(), { signal })
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    if (hash.digest('hex') !== digest) {
      throw new HarnessError('Desktop installer SHA-512 checksum mismatch', 'ERR_CHECKSUM_MISMATCH')
    }
  } catch (error) {
    await unlink(destination)
    throw error
  }
}

async function prepareCache(directory: string, current: string, signal: AbortSignal): Promise<Stats | undefined> {
  signal.throwIfAborted()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new HarnessError('Desktop installer cache must be a directory', 'DESKTOP_UPDATE_CACHE_DIRECTORY')
  let cached: Stats | undefined
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!/^installer-[0-9a-f]{64}\.partial$/.test(entry.name)) continue
    signal.throwIfAborted()
    const path = join(directory, entry.name)
    if (entry.name === current && entry.isFile()) {
      cached = await lstat(path)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      await unlink(path)
    } else if (entry.name === current) {
      throw new HarnessError('Desktop installer cache entry must be a regular file', 'DESKTOP_UPDATE_CACHE_ENTRY')
    }
  }
  return cached
}

async function matchesDigest(file: string, expected: string, signal: AbortSignal): Promise<boolean> {
  const hash = createHash('sha512')
  const input: AsyncIterable<Buffer> = createReadStream(file, { signal })
  for await (const chunk of input) hash.update(chunk)
  signal.throwIfAborted()
  return hash.digest('hex') === expected
}

async function transferToCache(
  partial: string,
  target: DownloadTarget,
  offset: number,
  options: DownloadOptions,
  signal: AbortSignal,
  request: TransferRequest,
): Promise<void> {
  const beganWithPartial = offset > 0
  for (;;) {
    const attempt = await request(offset, async (response, bodySignal, onBytes) => {
      const plan = planTransfer(response, offset, target.size, options.sha2)
      if (plan === 'restart') return plan
      if (beganWithPartial && plan.total !== undefined && (plan.start === 0 || target.size === undefined)) {
        reportProgress(options.onProgress, plan.total, plan.start, 0, 0)
      }
      await saveResponse(response, partial, plan, options, bodySignal, onBytes)
      return { start: plan.start }
    })
    if (attempt !== 'restart' && await matchesDigest(partial, target.digest, signal)) return

    await unlink(partial)
    if (attempt !== 'restart' && attempt.start === 0) {
      throw new HarnessError('Desktop installer SHA-512 checksum mismatch', 'ERR_CHECKSUM_MISMATCH')
    }
    // A failed continuation gets one clean GET. A bad full response clears the cache and fails.
    offset = 0
  }
}

function planTransfer(
  response: InstallerResponse,
  offset: number,
  size: number | undefined,
  sha2: DownloadOptions['sha2'],
): TransferPlan | 'restart' {
  const status = response.statusCode
  if (status === 416 && offset > 0) return 'restart'
  if (status !== 200 && status !== 206) {
    throw new HarnessError(`Desktop installer download returned HTTP ${status ?? 'unknown'}`, 'UPDATE_INSTALLER_HTTP')
  }
  const checksum = response.headers['x-checksum-sha2']
  if (sha2 != null && checksum !== undefined && sha2 !== checksum) {
    throw new HarnessError('Desktop installer checksum header did not match the release', 'ERR_CHECKSUM_MISMATCH')
  }

  const encoding = response.headers['content-encoding']
  const lengthHeader = response.headers['content-length']
  const length = typeof lengthHeader === 'string' ? byteCount(lengthHeader) : undefined
  const identity = encoding === undefined || (typeof encoding === 'string' && encoding.toLowerCase() === 'identity')
  if (status === 206 && offset > 0) {
    const contentRange = response.headers['content-range']
    const range = typeof contentRange === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange) : null
    const start = range === null ? undefined : byteCount(range[1])
    const end = range === null ? undefined : byteCount(range[2])
    const total = range === null ? undefined : byteCount(range[3])
    if (!identity || start !== offset || total === undefined || total <= offset || end !== total - 1
      || (size !== undefined && total !== size) || (lengthHeader !== undefined && length !== total - offset)) {
      return 'restart'
    }
    return { start, total }
  }
  if (status !== 200 || !identity || (lengthHeader !== undefined && length === undefined)
    || (size !== undefined && length !== undefined && size !== length)) {
    throw new HarnessError('Desktop installer returned invalid length or range headers', 'UPDATE_INSTALLER_RESPONSE')
  }
  return { start: 0, total: size ?? length }
}

function byteCount(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined
  const count = Number(value)
  return Number.isSafeInteger(count) ? count : undefined
}

async function saveResponse(
  response: InstallerResponse,
  partial: string,
  plan: TransferPlan,
  options: DownloadOptions,
  signal: AbortSignal,
  onBytes: () => void,
): Promise<void> {
  const input: AsyncIterable<Buffer> = addAbortSignal(signal, response)
  signal.throwIfAborted()
  const file = await open(partial, plan.start > 0 ? 'a' : 'w', 0o600)
  let offset = plan.start
  let lastReported = offset
  const started = performance.now()
  let nextReport = started
  const report = (total: number, now: number): void => {
    const bytesPerSecond = Math.round((offset - plan.start) * 1000 / Math.max(1, now - started))
    reportProgress(options.onProgress, total, offset, offset - lastReported, bytesPerSecond)
    lastReported = offset
    nextReport = now + 1000
  }
  try {
    for await (const chunk of input) {
      onBytes()
      signal.throwIfAborted()
      if (plan.total !== undefined && chunk.length > plan.total - offset) {
        throw new HarnessError('Desktop installer sent more bytes than declared', 'UPDATE_INSTALLER_RESPONSE')
      }
      await file.writeFile(chunk)
      offset += chunk.length
      const now = performance.now()
      if (plan.total !== undefined && offset < plan.total && now >= nextReport) report(plan.total, now)
    }
    signal.throwIfAborted()
    if (offset === 0 || (plan.total !== undefined && offset !== plan.total)) {
      throw new HarnessError('Desktop installer response ended before the declared size', 'UPDATE_INSTALLER_CONNECTION')
    }
  } finally {
    await file.close()
  }
  report(offset, performance.now())
}

function reportProgress(
  onProgress: DownloadOptions['onProgress'],
  total: number,
  transferred: number,
  delta: number,
  bytesPerSecond: number,
): void {
  onProgress?.({ total, transferred, percent: transferred / total * 100, delta, bytesPerSecond })
}
