import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type RequestListener, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancellationToken, type ProgressInfo } from 'electron-updater'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DesktopUpdateHttpExecutor, type DesktopUpdateResumeOptions } from '../src/updates/electron-updater/http-executor.ts'
import type { InstallerRequestFactory } from '../src/updates/electron-updater/installer-request.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, link: vi.fn(fs.link), open: vi.fn(fs.open) }
})

const installer = Buffer.from('fixture installer contents\n'.repeat(256))
const checksum = (bytes: Buffer): string => createHash('sha512').update(bytes).digest('base64')
const digest = checksum(installer)
const prefixSize = 1024

class LoopbackExecutor extends DesktopUpdateHttpExecutor {
  protected override createInstallerRequest: InstallerRequestFactory = request
}

function sendFull(response: ServerResponse, bytes = installer): void {
  response.writeHead(200, { 'Content-Length': bytes.length }).end(bytes)
}

function sendRange(response: ServerResponse, start: number): void {
  response.writeHead(206, {
    'Content-Length': installer.length - start,
    'Content-Range': `bytes ${start}-${installer.length - 1}/${installer.length}`,
  }).end(installer.subarray(start))
}

async function listen(handler: RequestListener): Promise<URL> {
  const server = createServer(handler)
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error === undefined) resolve(); else reject(error) })
    server.closeAllConnections()
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Fixture needs an assigned TCP port')
  return new URL(`http://127.0.0.1:${address.port}/installer.exe`)
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-install-resume-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const pending = join(root, 'pending')
  await mkdir(pending)
  const destination = join(pending, 'temp-installer.exe')
  const cache = join(root, 'next-resume')
  const ranges: (string | undefined)[] = []
  let handler: RequestListener = (_incoming, response) => { sendFull(response) }
  const url = await listen((incoming, response) => {
    ranges.push(incoming.headers.range)
    handler(incoming, response)
  })
  const executor = (overrides?: Partial<DesktopUpdateResumeOptions>) =>
    new LoopbackExecutor(60_000, undefined, { getVersion: () => '2.0.0', ...overrides })
  const options = { cancellationToken: new CancellationToken(), sha512: digest }
  const partial = async () => {
    const entries = (await readdir(cache)).filter(name => name.endsWith('.partial'))
    expect(entries).toHaveLength(1)
    return join(cache, entries[0]!)
  }
  const seed = async (bytes = installer.subarray(0, prefixSize), overrides?: Partial<DesktopUpdateResumeOptions>) => {
    await executor(overrides).download(url, destination, options)
    await unlink(destination)
    await writeFile(await partial(), bytes)
    ranges.length = 0
  }
  return { cache, destination, executor, options, partial, pending, ranges, root, seed, url,
    respond: (next: RequestListener) => { handler = next } }
}

describe('Windows Next installer downloads', () => {
  it.each([true, false])('resumes after a TCP disconnect and reports stored bytes (feed size %s)', async (feedSize) => {
    const f = await fixture()
    let connection: ServerResponse | undefined
    f.respond((_incoming, response) => {
      connection = response
      response.writeHead(200, { 'Content-Length': installer.length })
      response.write(installer.subarray(0, prefixSize))
    })
    await expect(f.executor().download(f.url, f.destination, {
      ...f.options,
      // The executor reports progress after writing to disk, so the server can cut the connection here.
      onProgress: () => { connection?.destroy() },
    })).rejects.toMatchObject({ code: 'UPDATE_INSTALLER_CONNECTION' })
    await expect(stat(f.destination)).rejects.toMatchObject({ code: 'ENOENT' })
    const stored = await readFile(await f.partial())
    expect(stored.length).toBeGreaterThan(0)
    expect(stored).toEqual(installer.subarray(0, stored.length))

    f.respond((_incoming, response) => { sendRange(response, stored.length) })
    const getSize = vi.fn(() => feedSize ? installer.length : undefined)
    const progress: ProgressInfo[] = []
    const requestsAtInitialProgress: number[] = []
    const destination = join(f.pending, '0-temp-installer.exe')
    await expect(f.executor({ getSize }).download(f.url, destination, {
      ...f.options,
      onProgress: (info) => {
        if (progress.length === 0) requestsAtInitialProgress.push(f.ranges.length)
        progress.push(info)
      },
    })).resolves.toBe(destination)
    expect(getSize).toHaveBeenCalledExactlyOnceWith(digest)
    expect(requestsAtInitialProgress).toEqual([feedSize ? 1 : 2])
    expect(f.ranges).toEqual([undefined, `bytes=${stored.length}-`])
    expect(progress[0]).toMatchObject({ transferred: stored.length, total: installer.length, delta: 0 })
    expect(progress.at(-1)).toMatchObject({ transferred: installer.length, percent: 100 })
    expect(await readFile(destination)).toEqual(installer)
  })

  it('replaces cached bytes when the server ignores Range', async () => {
    const f = await fixture()
    await f.seed(Buffer.alloc(prefixSize, 255))
    const progress: ProgressInfo[] = []
    await f.executor({ getSize: () => installer.length }).download(f.url, f.destination, {
      ...f.options,
      onProgress: (info) => { progress.push(info) },
    })
    expect(f.ranges).toEqual([`bytes=${prefixSize}-`])
    expect(progress[0]).toMatchObject({ transferred: prefixSize })
    expect(progress[1]).toMatchObject({ transferred: 0 })
    expect(await readFile(f.destination)).toEqual(installer)
    expect(await readFile(await f.partial())).toEqual(installer)
  })

  it.each(['unsatisfiable', 'wrong start', 'wrong size', 'wrong length', 'encoded', 'corrupt prefix'])(
    'retries with one full GET after a continuation fails (%s)', async (failure) => {
      const f = await fixture()
      await f.seed(failure === 'corrupt prefix' ? Buffer.alloc(prefixSize, 255) : undefined)
      f.respond((incoming, response) => {
        if (incoming.headers.range === undefined) {
          sendFull(response)
        } else if (failure === 'unsatisfiable') {
          response.writeHead(416, { 'Content-Range': `bytes */${installer.length}` }).end()
        } else if (failure === 'corrupt prefix') {
          sendRange(response, prefixSize)
        } else {
          const start = failure === 'wrong start' ? prefixSize - 1 : prefixSize
          const total = failure === 'wrong size' ? installer.length + 1 : installer.length
          response.writeHead(206, {
            'Content-Range': `bytes ${start}-${total - 1}/${total}`,
            ...(failure === 'wrong length' ? { 'Content-Length': installer.length - start + 1 } : {}),
            ...(failure === 'encoded' ? { 'Content-Encoding': 'gzip' } : {}),
          }).end(installer.subarray(prefixSize))
        }
      })
      await f.executor({ getSize: () => installer.length }).download(f.url, f.destination, f.options)
      expect(f.ranges).toEqual([`bytes=${prefixSize}-`, undefined])
      expect(await readFile(f.destination)).toEqual(installer)
      expect(await readFile(await f.partial())).toEqual(installer)
    },
  )

  it('rejects a bad full response and clears its cache entry', async () => {
    const f = await fixture()
    f.respond((_incoming, response) => { sendFull(response, Buffer.alloc(installer.length, 255)) })
    await expect(f.executor().download(f.url, f.destination, f.options)).rejects.toMatchObject({ code: 'ERR_CHECKSUM_MISMATCH' })
    expect(f.ranges).toEqual([undefined])
    expect(await readdir(f.cache)).toEqual([])
    await expect(stat(f.destination)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('hard-links a verified cache entry again when staging is lost after restart', async () => {
    const f = await fixture()
    await f.executor().download(f.url, f.destination, f.options)
    const partial = await f.partial()
    const cached = await stat(partial)
    expect(cached.nlink).toBe(2)
    expect(await stat(f.destination)).toMatchObject({ dev: cached.dev, ino: cached.ino })

    await rename(f.destination, join(f.root, 'installer-moved.exe'))
    const progress = vi.fn<(info: ProgressInfo) => void>()
    await f.executor().download(f.url, f.destination, { ...f.options, onProgress: progress })
    expect(f.ranges).toEqual([undefined])
    expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transferred: installer.length, percent: 100 }))
    expect(await stat(f.destination)).toMatchObject({ dev: cached.dev, ino: cached.ino, nlink: 3 })
    expect(await readFile(f.destination)).toEqual(installer)
  })

  it.each(['version', 'digest'])('retires an old partial when the %s changes', async (changed) => {
    const f = await fixture()
    await f.seed()
    const old = await f.partial()
    const unrelated = join(f.cache, 'keep.txt')
    await writeFile(unrelated, 'keep')
    const next = changed === 'digest' ? Buffer.from('replacement payload') : installer
    const version = changed === 'version' ? '2.0.1' : '2.0.0'
    f.respond((_incoming, response) => { sendFull(response, next) })
    await f.executor({ getVersion: () => version }).download(f.url, f.destination, { ...f.options, sha512: checksum(next) })
    expect(f.ranges).toEqual([undefined])
    await expect(stat(old)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(unrelated, 'utf8')).toBe('keep')
    expect(await readFile(f.destination)).toEqual(next)
  })

  it('preserves the linked inode when a new download replaces a corrupt cache entry', async () => {
    const f = await fixture()
    await f.executor().download(f.url, f.destination, f.options)
    const pending = join(f.pending, '0-temp-installer.exe')
    const old = Buffer.from('truncated staging file')
    await writeFile(f.destination, old)
    await f.executor().download(f.url, pending, f.options)
    expect(f.ranges).toEqual([undefined, undefined])
    expect(await readFile(pending)).toEqual(installer)
    expect(await readFile(f.destination)).toEqual(old)
  })

  it('copies to an exclusive file when the filesystem reports a cross-volume link', async () => {
    const f = await fixture()
    await f.seed(installer)
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('Cross-volume link'), { code: 'EXDEV' }))
    await f.executor().download(f.url, f.destination, f.options)
    expect(f.ranges).toEqual([])
    expect((await stat(f.destination)).nlink).toBe(1)
    expect((await stat(await f.partial())).nlink).toBe(1)
    expect(await readFile(f.destination)).toEqual(installer)
  })

  it.each([true, false])('leaves an existing destination link intact (copy fallback %s)', async (fallback) => {
    const f = await fixture()
    await f.seed(installer)
    const other = join(f.root, 'other.exe')
    await writeFile(other, 'other')
    await link(other, f.destination)
    if (fallback) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('Cross-volume link'), { code: 'EXDEV' }))
    await expect(f.executor().download(f.url, f.destination, f.options)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(f.ranges).toEqual([])
    expect(await readFile(other, 'utf8')).toBe('other')
    expect(await stat(f.destination)).toMatchObject({ ino: (await stat(other)).ino, nlink: 2 })
  })

  it.each([true, false])('awaits cleanup when staging is cancelled (copy fallback %s)', async (fallback) => {
    const f = await fixture()
    await f.seed(installer)
    const token = new CancellationToken()
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    if (fallback) {
      vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('Cross-volume link'), { code: 'EXDEV' }))
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await fs.open(...args)
        token.cancel()
        return handle
      })
    } else {
      vi.mocked(link).mockImplementationOnce(async (...args) => {
        await fs.link(...args)
        token.cancel()
      })
    }
    const executor = f.executor()
    await expect(executor.download(f.url, f.destination, { ...f.options, cancellationToken: token })).rejects.toThrow('cancelled')
    await expect(stat(f.destination)).rejects.toMatchObject({ code: 'ENOENT' })
    await executor.download(f.url, f.destination, f.options)
    expect(f.ranges).toEqual([])
    expect(await readFile(f.destination)).toEqual(installer)
  })

  it('returns the upstream cancellation and retains the writes that reached disk', async () => {
    const f = await fixture()
    const token = new CancellationToken()
    f.respond((_incoming, response) => {
      response.writeHead(200, { 'Content-Length': installer.length })
      response.write(installer.subarray(0, prefixSize))
    })
    const executor = f.executor()
    await expect(executor.download(f.url, f.destination, {
      ...f.options, cancellationToken: token, onProgress: () => { token.cancel() },
    })).rejects.toThrow('cancelled')
    expect(token.listenerCount('cancel')).toBe(0)
    const stored = await readFile(await f.partial())
    expect(stored.length).toBeGreaterThan(0)
    f.respond((_incoming, response) => { sendRange(response, stored.length) })
    await executor.download(f.url, f.destination, f.options)
    expect(f.ranges).toEqual([undefined, `bytes=${stored.length}-`])
    expect(await readFile(f.destination)).toEqual(installer)
  })

  it('preserves the Range across redirects and drops caller headers when crossing origins', async () => {
    const f = await fixture()
    await f.seed()
    const targetHeaders = vi.fn<(headers: IncomingHttpHeaders) => void>()
    const target = await listen((incoming, response) => {
      targetHeaders(incoming.headers)
      sendRange(response, prefixSize)
    })
    const sameOriginHeaders = vi.fn<(headers: IncomingHttpHeaders) => void>()
    f.respond((incoming, response) => {
      if (incoming.url === '/installer.exe') response.writeHead(302, { Location: '/same-origin' }).end()
      else {
        sameOriginHeaders(incoming.headers)
        response.writeHead(302, { Location: target.href }).end()
      }
    })
    const headers = { Authorization: 'fixture-auth', Cookie: 'test=fixture', 'X-Custom-Mirror': 'fixture-mirror' }
    await f.executor().download(f.url, f.destination, { ...f.options, headers })
    const range = `bytes=${prefixSize}-`
    expect(sameOriginHeaders).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      range, authorization: headers.Authorization, cookie: headers.Cookie, 'x-custom-mirror': headers['X-Custom-Mirror'],
    }))
    expect(targetHeaders).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ range, 'accept-encoding': 'identity' }))
    const forwarded = targetHeaders.mock.calls[0]?.[0]
    expect(forwarded).not.toHaveProperty('authorization')
    expect(forwarded).not.toHaveProperty('cookie')
    expect(forwarded).not.toHaveProperty('x-custom-mirror')
    expect(await readFile(f.destination)).toEqual(installer)
  })

  it('keeps non-installer paths and absent or invalid metadata on electron-updater', async () => {
    const f = await fixture()
    const original = vi.spyOn(ElectronHttpExecutor.prototype, 'download').mockResolvedValue('from upstream')
    onTestFinished(() => { original.mockRestore() })
    const requests = [
      [f.executor(), join(f.root, 'temp-installer.exe'), f.options],
      [f.executor(), join(f.pending, 'temp-archive.zip'), f.options],
      [f.executor(), join(f.pending, 'installer.exe'), f.options],
      [f.executor({ getVersion: () => undefined }), f.destination, f.options],
      [f.executor(), f.destination, { ...f.options, sha512: null }],
      [f.executor(), f.destination, { ...f.options, sha512: 'malformed' }],
      [new LoopbackExecutor(60_000), f.destination, f.options],
    ] as const
    for (const [executor, destination, options] of requests) {
      await expect(executor.download(f.url, destination, options)).resolves.toBe('from upstream')
    }
    expect(original).toHaveBeenCalledTimes(requests.length)
    await expect(stat(f.cache)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
