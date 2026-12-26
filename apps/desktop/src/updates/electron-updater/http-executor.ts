/** Electron updater inactivity deadlines and opt-in persistent NSIS installer downloads. */
import { basename, dirname, isAbsolute, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import type { ClientRequest, IncomingMessage } from 'electron'
import { requestInstaller, type InstallerRequestFactory } from './installer-request.ts'
import { downloadInstaller, installerSha512 } from './resume-download.ts'

type DownloadOptions = Parameters<ElectronHttpExecutor['download']>[2]

/** Persistent full-installer cache for an explicitly enabled Windows Next updater. */
export interface DesktopUpdateResumeOptions {
  /** Absolute test override. The default is next-resume beside electron-updater's pending directory. */
  readonly cacheDirectory?: string
  /** Version of the currently confirmed release. Undefined delegates to the library. */
  readonly getVersion: () => string | undefined
  /** Optional positive byte count from the confirmed feed keyed by the digest as supplied by electron-updater. */
  readonly getSize?: (sha512: string) => number | undefined
}

/** Retains electron-updater transport and proxy handling while bounding silent connections. */
export class DesktopUpdateHttpExecutor extends ElectronHttpExecutor {
  private downloadingInstaller = false

  /**
   * @param idleTimeoutMs - Maximum silence before headers or between response chunks, not a total download deadline.
   * @param proxyLogin - Existing updater login event forwarding.
   * @param resume - Persistent cache for the Windows Next full-installer path.
   */
  constructor(
    private readonly idleTimeoutMs: number,
    proxyLogin?: ConstructorParameters<typeof ElectronHttpExecutor>[0],
    private readonly resume?: DesktopUpdateResumeOptions,
  ) {
    super(proxyLogin)
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1000 || idleTimeoutMs > 2_147_483_647) {
      throw new Error('desktop update: HTTP idle timeout must be an integer from 1000 through 2147483647')
    }
    if (resume?.cacheDirectory !== undefined && !isAbsolute(resume.cacheDirectory)) {
      throw new HarnessError('Desktop installer cache directory must be an absolute path', 'DESKTOP_UPDATE_CACHE_DIRECTORY')
    }
  }

  /**
   * Stage a complete, checksum-verified installer while retaining downloaded bytes for another attempt.
   * @param url - Resolved download URL from electron-updater.
   * @param destination - Temporary destination owned by electron-updater.
   * @param options - Feed digest, request headers, progress, and cancellation.
   * @returns The upstream destination after the download and staging finish.
   */
  override async download(url: URL, destination: string, options: DownloadOptions): Promise<string> {
    const resume = this.resume
    const sha512 = options.sha512
    const pending = dirname(destination)
    if (resume === undefined || sha512 == null || !isAbsolute(destination)
      || basename(pending).toLowerCase() !== 'pending' || !/^(?:\d+-)?temp-.+\.exe$/i.test(basename(destination))
      || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      return super.download(url, destination, options)
    }
    const digest = installerSha512(sha512)
    if (digest === undefined) return super.download(url, destination, options)
    const version = resume.getVersion()
    if (version === undefined) return super.download(url, destination, options)
    if (this.downloadingInstaller) {
      throw new HarnessError('A desktop installer download is already in progress', 'EBUSY')
    }

    const feedSize = resume.getSize?.(sha512)
    const size = feedSize !== undefined && Number.isSafeInteger(feedSize) && feedSize > 0 ? feedSize : undefined
    const cacheDirectory = resume.cacheDirectory ?? join(dirname(pending), 'next-resume')
    const abort = new AbortController()
    let transfer: Promise<string> | undefined
    this.downloadingInstaller = true
    try {
      return await options.cancellationToken.createPromise<string>((resolve, reject, onCancel) => {
        onCancel(() => { abort.abort() })
        transfer = downloadInstaller(destination, { cacheDirectory, version, digest, size },
          options, abort.signal, (offset, consume) => requestInstaller(url, {
            create: (requestOptions, receive) => this.createInstallerRequest(requestOptions, receive),
            headers: options.headers,
            offset,
            idleTimeoutMs: this.idleTimeoutMs,
            maxRedirects: this.maxRedirects,
            signal: abort.signal,
            consume,
          }))
        void transfer.then(resolve, reject)
      })
    } finally {
      // The upstream token rejects immediately. Keep cache ownership until file I/O has settled.
      if (abort.signal.aborted && transfer !== undefined) await Promise.allSettled([transfer])
      this.downloadingInstaller = false
    }
  }

  /** Use the library's Electron session and proxy-login callback for the installer GET. */
  protected createInstallerRequest: InstallerRequestFactory = (options, receive) =>
    this.createRequest({ ...options, redirect: 'manual' }, receive)

  override addErrorAndTimeoutHandlers(request: ClientRequest, reject: (error: Error) => void): void {
    // The upstream socket timer is for Node HTTP; Electron ClientRequest has response/close events instead.
    super.addErrorAndTimeoutHandlers(request, reject, this.idleTimeoutMs)
    let response: IncomingMessage | undefined
    let timer: ReturnType<typeof setTimeout>
    const stop = (): void => {
      clearTimeout(timer)
      request.off('response', onResponse)
      request.off('abort', stop)
      request.off('error', stop)
      response?.off('data', refresh)
      response?.off('end', stop)
      response?.off('error', stop)
    }
    const refresh = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        stop()
        reject(Object.assign(new Error('Desktop update connection timed out'), { code: 'ETIMEDOUT' }))
        request.abort()
      }, this.idleTimeoutMs)
    }
    const onResponse = (incoming: IncomingMessage): void => {
      response = incoming
      response.on('data', refresh)
      response.once('end', stop)
      response.once('error', stop)
      refresh()
    }
    request.once('response', onResponse)
    // Electron 44 can emit writable close after finish, before response headers arrive.
    request.once('abort', stop)
    request.once('error', stop)
    refresh()
  }
}
