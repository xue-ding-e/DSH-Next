/** Measure installer and manifest traffic independently across Electron processes sharing one private cache. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const INSTALLED_VERSION = '1.0.0-rc.1'
const UPDATE_VERSION = '1.0.0-rc.2'
const CACHE_NAME = 'cache'
const PREFIX_BYTES = 1024 * 1024
const PAYLOAD = Buffer.concat([Buffer.alloc(PREFIX_BYTES, 0x51), Buffer.alloc(PREFIX_BYTES, 0xa7)])
const SHA512 = createHash('sha512').update(PAYLOAD).digest('base64')

/**
 * Exercise a real interrupted response and test that recovery transfers only the missing bytes.
 * @param {string} directory - Private root shared by this run's Electron children.
 * @param {(args: string[]) => Promise<void>} run - Launches the fixture and waits for Electron to exit.
 * @param {{ version: string, channel: string }} [packaged] - Current release identity for the packaged launch scenario.
 * @returns {Promise<void>} Resolves after every scenario has verified its state and HTTP traffic.
 */
export async function qualifyWindowsUpdaterRetry(directory, run, packaged) {
  const installedVersion = packaged?.version ?? INSTALLED_VERSION
  const channel = packaged?.channel ?? 'rc'
  const nextMajor = Number(installedVersion.split('.')[0]) + 1
  const suffix = channel === 'latest' ? '' : '-' + channel + '.1'
  const updateVersion = packaged ? nextMajor + '.0.0' + suffix : UPDATE_VERSION
  const installer = '/dsh-next-' + updateVersion + '-win-x64-unsigned.exe'
  const manifest = Buffer.from(JSON.stringify({
    version: updateVersion,
    files: [{ url: installer.slice(1), size: PAYLOAD.length, sha512: SHA512 }],
    path: installer.slice(1),
    sha512: SHA512,
  }))
  const requests = []
  const partialDirectory = join(directory, CACHE_NAME, 'next-resume')
  let scenario
  let disconnect
  let disconnectError
  let partialFile

  async function interruptAfterCacheWrite(socket) {
    while (!socket.destroyed) {
      const entries = await readdir(partialDirectory).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const file = entries.find(name => name.endsWith('.partial'))
      if (file && (await stat(join(partialDirectory, file))).size === PREFIX_BYTES) {
        partialFile = join(partialDirectory, file)
        socket.end()
        return
      }
      await delay(20)
    }
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    const range = request.headers.range ?? null
    const record = { path, method: request.method, range, status: 404, contentRange: null, bytes: 0 }
    requests.push(record)
    response.setHeader('Cache-Control', 'no-store')
    if (path === '/' + channel + '.yml' || path === '/latest.yml') {
      record.status = 200
      response.writeHead(200, { 'Content-Type': 'application/yaml', 'Content-Length': manifest.length })
      response.end(manifest, () => { record.bytes = manifest.length })
      return
    }
    if (path !== installer || request.method !== 'GET') {
      response.writeHead(record.status).end()
      return
    }

    response.setHeader('Accept-Ranges', 'bytes')
    response.setHeader('ETag', '"next-updater-retry"')
    response.setHeader('Content-Type', 'application/octet-stream')
    if (range === null) {
      record.status = 200
      response.writeHead(200, { 'Content-Length': PAYLOAD.length })
      if (scenario === 'interrupt') {
        const socket = response.socket
        // A completed server write can precede Electron's cache write. Close once the prefix is on disk.
        response.write(PAYLOAD.subarray(0, PREFIX_BYTES), error => {
          if (error) return
          record.bytes = PREFIX_BYTES
          disconnect = interruptAfterCacheWrite(socket).catch(failure => {
            disconnectError = failure
            socket.destroy()
          })
        })
      } else {
        response.end(PAYLOAD, () => { record.bytes = PAYLOAD.length })
      }
      return
    }

    const match = /^bytes=(\d+)-(\d+)?$/.exec(range)
    const start = match ? Number(match[1]) : PAYLOAD.length
    const end = match?.[2] ? Number(match[2]) : PAYLOAD.length - 1
    if (start > end || end >= PAYLOAD.length) {
      record.status = 416
      response.writeHead(416, { 'Content-Range': 'bytes */' + PAYLOAD.length }).end()
      return
    }
    const suffix = PAYLOAD.subarray(start, end + 1)
    record.status = 206
    record.contentRange = 'bytes ' + start + '-' + end + '/' + PAYLOAD.length
    response.writeHead(206, { 'Content-Range': record.contentRange, 'Content-Length': suffix.length })
    response.end(suffix, () => { record.bytes = suffix.length })
  })

  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  try {
    await writeFile(join(directory, 'app-update.yml'), JSON.stringify({
      provider: 'generic', url: 'http://127.0.0.1:' + server.address().port + '/',
      channel, updaterCacheDirName: CACHE_NAME,
    }))
    async function qualify(name, expectedInstallers) {
      scenario = name
      const before = requests.length
      try {
        await run([name, installedVersion, updateVersion, SHA512])
      } finally {
        console.log('UPDATE_RETRY_HTTP ' + JSON.stringify({ scenario: name, requests: requests.slice(before) }))
      }
      const observed = requests.slice(before)
      const metadata = observed.filter(record => record.path.endsWith('.yml'))
      assert.ok(metadata.length > 0 && metadata.every(record => record.status === 200 && record.bytes === manifest.length))
      const installers = observed.filter(record => record.path === installer)
      assert.deepEqual(installers.map(({ method, status, contentRange, bytes }) => ({ method, status, contentRange, bytes })), expectedInstallers, name)
      return installers
    }

    if (packaged) {
      await qualify('packaged', [{ method: 'GET', status: 200, contentRange: null, bytes: PAYLOAD.length }])
      return
    }
    await qualify('empty-cache', [])
    const [interrupted] = await qualify('interrupt', [
      { method: 'GET', status: 200, contentRange: null, bytes: PREFIX_BYTES },
    ])
    assert.equal(interrupted.range, null)
    await disconnect
    assert.ifError(disconnectError)
    assert.ok(partialFile, 'The first Electron process must retain the downloaded prefix')
    assert.deepEqual(await readFile(partialFile), PAYLOAD.subarray(0, PREFIX_BYTES))
    const [resumed] = await qualify('resume', [
      { method: 'GET', status: 206, contentRange: 'bytes ' + PREFIX_BYTES + '-' + (PAYLOAD.length - 1) + '/' + PAYLOAD.length,
        bytes: PAYLOAD.length - PREFIX_BYTES },
    ])
    assert.ok(resumed.range === 'bytes=' + PREFIX_BYTES + '-' || resumed.range === 'bytes=' + PREFIX_BYTES + '-' + (PAYLOAD.length - 1))
    await qualify('reopen', [])
    await qualify('corrupt-cache', [])
  } finally {
    const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections()
    await closed
    await disconnect
  }
}
