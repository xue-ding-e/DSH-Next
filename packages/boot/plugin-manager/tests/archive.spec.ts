/** Archive verification against package files packed by node-tar. */
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { Pax } from 'tar'
import { expect, it, onTestFinished } from 'vitest'
import { readLocalArchiveManifest } from '../src/archive.ts'
import { packTestArchive } from './archive-fixture.ts'

const manifest = { name: '@example/plugin', version: '1.0.0', engines: { dsh: '*' } }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'manager-archive-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const tarball = join(dir, 'plugin.tgz')
  const packageJson = join(dir, 'package.json')
  writeFileSync(packageJson, JSON.stringify(manifest))
  return { dir, tarball, packageJson }
}

it.each(['', 'package', 'a'.repeat(160)])('reads the manifest under tar prefix %j', async (prefix) => {
  const { dir, tarball } = fixture()
  packTestArchive(tarball, dir, { prefix, gzip: prefix !== '' })
  expect(await readLocalArchiveManifest(tarball)).toEqual(manifest)
})

it('requires a single root package.json with a package identity', async () => {
  const { dir, tarball, packageJson } = fixture()
  writeFileSync(join(dir, 'README'), 'example\n')
  packTestArchive(tarball, dir, { files: ['README'] })
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('no root package.json')
  packTestArchive(tarball, dir, { files: ['package.json', 'package.json'] })
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('multiple root package.json entries')
  writeFileSync(packageJson, '{"name":"plugin"}')
  packTestArchive(tarball, dir)
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('nonempty name and version')
})

it('checks the manifest file type and size', async () => {
  const { dir, tarball, packageJson } = fixture()
  linkSync(packageJson, join(dir, 'same-file'))
  packTestArchive(tarball, dir, { files: ['same-file', 'package.json'] })
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('must be a regular file')
  writeFileSync(packageJson, ' '.repeat(1024 * 1024 + 1))
  packTestArchive(tarball, dir, { gzip: false })
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('exceeds 1048576 bytes')
})

it('rejects a tar header whose oversized metadata could change the manifest path', async () => {
  const { dir, tarball } = fixture()
  packTestArchive(tarball, dir, { gzip: false })
  const extension = new Pax({ path: `package/${'x'.repeat(1024 * 1024)}` }).encode()
  writeFileSync(tarball, Buffer.concat([extension, readFileSync(tarball)]))
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('unsupported manifest entry or tar header')
})

it('rejects a truncated tar or gzip stream even after a complete package.json', async () => {
  const { dir, tarball } = fixture()
  packTestArchive(tarball, dir)
  const gzip = readFileSync(tarball)
  writeFileSync(tarball, gzip.subarray(0, -8))
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('unexpected end of file')
  writeFileSync(tarball, gzipSync(gunzipSync(gzip).subarray(0, -1024)))
  await expect(readLocalArchiveManifest(tarball)).rejects.toThrow('tar archive is truncated')
})

it('accepts tar padding beyond the end marker', async () => {
  const { dir, tarball } = fixture()
  packTestArchive(tarball, dir, { gzip: false })
  writeFileSync(tarball, gzipSync(Buffer.concat([readFileSync(tarball), Buffer.alloc(64 * 1024)])))
  expect(await readLocalArchiveManifest(tarball)).toEqual(manifest)
})
