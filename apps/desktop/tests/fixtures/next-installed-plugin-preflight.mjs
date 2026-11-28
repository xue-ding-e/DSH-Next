/** Exercise local archive preflight through an installed DSH Next CLI and its bundled pnpm. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const [outputDirectory, application] = process.argv.slice(2)
assert.ok(process.platform === 'win32' && outputDirectory && application)
const executable = await realpath(application)
assert.equal(basename(executable), 'DSH Next.exe')
const entry = join(dirname(executable), 'resources', 'app.asar', 'lib', 'next-cli-entry.js')
const system = process.env.SystemRoot
assert.ok(system)
const systemBin = join(system, 'System32')
const root = await mkdtemp(join(await realpath(outputDirectory), 'archive-preflight-'))
const next = join(root, 'next-home')
const official = join(root, 'official-home')
const user = join(root, 'user')
const roaming = join(user, 'roaming')
const local = join(user, 'local')
const temp = join(root, 'tmp')
const packs = join(root, 'test archives')
const registryConfig = join(root, 'empty.npmrc')
await Promise.all([next, official, roaming, local, temp, packs].map(path => mkdir(path, { recursive: true })))
await writeFile(registryConfig, '')

const env = {
  SystemRoot: system, WINDIR: system, ComSpec: join(systemBin, 'cmd.exe'), PATH: systemBin,
  PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: user, HOME: user, APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp,
  DSH_NEXT_HOME: next, DSH_HOME: official, DSH_TELEMETRY_DISABLED: '1',
  npm_config_userconfig: registryConfig, npm_config_globalconfig: registryConfig,
}
const profile = 'desktop'
const profileDir = join(next, 'profiles', profile)
const existingName = 'dsh-next-preflight-existing'
const incompatibleName = 'dsh-next-preflight-incompatible'
const payload = Buffer.from([0xff, 0x00, 0x0d, 0x0a])

function run(command, args, cwd, environment) {
  const child = spawnSync(command, args, {
    cwd, env: environment, windowsHide: true, encoding: 'utf8', timeout: 120_000,
  })
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  return { code: child.status, stdout: child.stdout, stderr: child.stderr }
}

async function pack(manifest, filename) {
  const source = await mkdtemp(join(root, 'pack-'))
  const contents = join(source, 'package')
  await mkdir(contents)
  await writeFile(join(contents, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(contents, 'sentinel.bin'), payload)
  const result = run(join(systemBin, 'tar.exe'), ['-czf', join(packs, filename), 'package'], source, env)
  assert.equal(result.code, 0, result.stderr)
}

function install(...archives) {
  return run(executable, [
    '--expose-internals', entry, 'plugin', '--profile', profile, 'add', ...archives,
    '--offline', '--ignore-scripts', `--store-dir=${join(root, 'store')}`, `--cache-dir=${join(root, 'cache')}`,
  ], packs, { ...env, ELECTRON_RUN_AS_NODE: '1' })
}

async function snapshot(path) {
  const entry = await lstat(path)
  if (entry.isSymbolicLink()) return { link: await readlink(path) }
  if (entry.isDirectory()) {
    const children = (await readdir(path)).sort()
    return Object.fromEntries(await Promise.all(children.map(async name => [name, await snapshot(join(path, name))])))
  }
  assert.ok(entry.isFile(), path)
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

await pack({ name: existingName, version: '1.0.0', engines: { dsh: '*' } }, 'existing.tgz')
await pack({ name: existingName, version: '2.0.0', engines: { dsh: '*' } }, 'compatible.tgz')
await pack({ name: incompatibleName, version: '1.0.0', engines: { dsh: '>=999.0.0' } }, 'incompatible.tgz')
const manifestPath = join(profileDir, 'package.json')
await mkdir(profileDir, { recursive: true })
await writeFile(manifestPath, JSON.stringify({
  name: 'dsh-next-preflight-profile', private: true, dsh: { profile: { bundles: [] } },
}))
const seed = install('./existing.tgz')
assert.equal(seed.code, 0, seed.stdout + seed.stderr)

const modules = join(profileDir, 'node_modules')
assert.deepEqual(await readFile(join(modules, existingName, 'sentinel.bin')), payload)
const protectedPaths = [manifestPath, join(profileDir, 'pnpm-lock.yaml'), modules]
const before = await Promise.all(protectedPaths.map(snapshot))
const refused = install('./compatible.tgz', 'file:incompatible.tgz')
assert.equal(refused.code, 1, refused.stdout + refused.stderr)
assert.ok(refused.stderr.includes(`Plugin ${incompatibleName}@1.0.0 is incompatible with dsh`), refused.stderr)
assert.ok(refused.stderr.includes('"engines.dsh":">=999.0.0"'), refused.stderr)
assert.ok(refused.stderr.includes('nothing was installed'), refused.stderr)
for (const [index, path] of protectedPaths.entries()) {
  assert.deepEqual(await snapshot(path), before[index], `${path} changed after the refused install`)
}
console.log('Verified the installed CLI rejects a mixed local archive batch before changing the profile.')
