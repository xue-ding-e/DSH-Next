/** Read npm package metadata from a local archive without extracting files. */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { list, type ReadEntry } from 'tar'

const MAX_MANIFEST_BYTES = 1024 * 1024

function invalidArchive(message: string, options?: ErrorOptions): Error {
  return /* plain-error: the preflight report combines these parser errors before pnpm runs. */ new Error(message, options)
}

/**
 * pnpm reads the manifest at the package root after removing the first path component, if present.
 * Normalize traversal segments too so multiple candidates for that file are refused.
 */
function isRootManifest(path: string): boolean {
  const portable = path.replaceAll('\\', '/')
  const relative = portable.slice(portable.indexOf('/') + 1)
  return posix.normalize(`/${relative}`) === '/package.json'
}

/**
 * Read the sole regular root package.json in an npm tarball. Its contents stay in memory.
 * @param filename Absolute local archive path.
 * @param signal Cancels the archive read.
 * @returns The manifest with its required package identity.
 * @throws If the archive or its package identity cannot be verified.
 */
export async function readLocalArchiveManifest(
  filename: string, signal?: AbortSignal,
): Promise<{ name: string; version: string }> {
  await using file = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK)
  if (!(await file.stat()).isFile()) throw invalidArchive('Expected a regular archive file.')
  const signature = Buffer.alloc(2)
  await file.read(signature, 0, signature.length, 0)

  const chunks: Buffer[] = []
  const state = { found: false, complete: false }
  const archive = list({
    strict: true,
    brotli: false,
    zstd: false,
    filter: isRootManifest,
    onReadEntry(entry) {
      if (state.found) throw invalidArchive('The archive contains multiple root package.json entries.')
      if (entry.type !== 'File' && entry.type !== 'OldFile') {
        throw invalidArchive('The archive root package.json must be a regular file.')
      }
      if (entry.size > MAX_MANIFEST_BYTES) {
        throw invalidArchive(`The archive package.json exceeds ${MAX_MANIFEST_BYTES} bytes.`)
      }
      entry.on('data', (chunk) => { chunks.push(chunk) })
      state.found = true
    },
  })
  archive.on('ignoredEntry', (entry: ReadEntry) => {
    if (entry.meta || isRootManifest(entry.path)) {
      throw invalidArchive('The archive contains an unsupported manifest entry or tar header.')
    }
  })
  archive.once('eof', () => { state.complete = true })
  const parse = async (body: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of body) {
      if (!state.complete) archive.write(chunk)
    }
    archive.end()
  }
  const body = file.createReadStream({ start: 0 })
  if (signature[0] === 0x1f && signature[1] === 0x8b) {
    await pipeline(body, createGunzip(), parse, { signal })
  } else {
    await pipeline(body, parse, { signal })
  }
  if (!state.complete) throw invalidArchive('The tar archive is truncated.')
  if (!state.found) throw invalidArchive('The archive has no root package.json.')
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch (cause) {
    throw invalidArchive('The archive package.json must be valid UTF-8 JSON.', { cause })
  }
  if (typeof value !== 'object' || value === null
    || !('name' in value) || typeof value.name !== 'string' || value.name.trim() === ''
    || !('version' in value) || typeof value.version !== 'string' || value.version.trim() === '') {
    throw invalidArchive('The archive package.json must declare a nonempty name and version.')
  }
  return { ...value, name: value.name, version: value.version }
}
