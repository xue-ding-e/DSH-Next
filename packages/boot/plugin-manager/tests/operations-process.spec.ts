/** The bounded drain and the tree stop are measured against real child processes. */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { getDshRuntimeVersion, initProfile, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { runPluginCommand, runProfilePnpm, type PackageOperationOptions } from '../src/operations.ts'
import { packTestArchive } from './archive-fixture.ts'

/** Holds the inherited pipes until its stop file appears, and ends on its own after a minute. */
const HOLDER_SCRIPT = `
const { existsSync } = require('node:fs')
setInterval(() => { if (existsSync(process.env.DSH_DESCENDANT_STOP_FILE)) process.exit(0) }, 50)
setTimeout(() => process.exit(0), 60000)
`

/** Writes a marker after the run is over, which only a stopped tree can prevent. */
const LATE_SCRIPT = `
setTimeout(() => { require('node:fs').writeFileSync(process.env.DSH_LATE_FILE, 'late') }, 1500)
setTimeout(() => process.exit(0), 60000)
`

/**
 * A child that exits immediately while its descendant inherits both pipes and
 * outlives it, so execa's promise cannot settle before the bounded drain. It
 * runs from a file because Windows cannot carry a nested `-e` argument.
 */
const DRAIN_CHILD = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const descendant = spawn(process.execPath, [process.env.DSH_DESCENDANT_SCRIPT], {
  stdio: ['ignore', 'inherit', 'inherit'],
})
writeFileSync(process.env.DSH_DESCENDANT_PID_FILE, String(descendant.pid))
console.log('installed')
setTimeout(() => process.exit(0), 50)
`

/** A child that starts a descendant and then never exits, so only the silence bound ends the run. */
const STALLED_CHILD = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const descendant = spawn(process.execPath, [process.env.DSH_DESCENDANT_SCRIPT], {
  stdio: ['ignore', 'inherit', 'inherit'],
})
writeFileSync(process.env.DSH_DESCENDANT_PID_FILE, String(descendant.pid))
console.log('installing')
setTimeout(() => process.exit(0), 60000)
`

/** Read the descendant's published pid, waiting for the write a loaded runner can delay. */
async function readPid(pidFile: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'))
      if (pid > 0) return pid
    }
    await sleep(25)
  }
  throw new Error('the descendant published no process id')
}

/** Wait until a descendant this spec killed is really gone, so its directory can be removed. */
async function awaitGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try { process.kill(pid, 0) } catch { return /* the descendant is gone */ }
    await sleep(25)
  }
}

/** A profile whose package run is `child`, with its descendant stopped during teardown. */
function fixture(child: string, descendant: string) {
  const home = mkdtempSync(join(tmpdir(), 'manager-run-'))
  const dir = join(home, 'profiles', 'test')
  const installAnchor = join(home, 'package.json')
  writeFileSync(installAnchor, '{}\n')
  initProfile(dir, [])
  const pidFile = join(home, 'descendant.pid')
  const stopFile = join(home, 'descendant.stop')
  const scriptFile = join(home, 'descendant.cjs')
  const lateFile = join(home, 'late.marker')
  writeFileSync(scriptFile, descendant)
  onTestFinished(async () => {
    // The stop file ends a surviving descendant on its own; the kill only shortens the wait.
    writeFileSync(stopFile, '')
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'))
      try { process.kill(pid, 'SIGKILL') } catch (_alreadyExited) { /* The descendant exited on its own timer, so there is nothing left to kill. */ }
      await awaitGone(pid)
    }
    rmSync(home, { recursive: true, force: true })
  })
  const options: PackageOperationOptions = {
    command: process.execPath, args: ['-e', child], execution: 'service', outputBytes: 1000,
    activateNewBundles: false,
    env: {
      DSH_DESCENDANT_PID_FILE: pidFile, DSH_DESCENDANT_STOP_FILE: stopFile,
      DSH_DESCENDANT_SCRIPT: scriptFile, DSH_LATE_FILE: lateFile,
    },
  }
  return { context: { home, profile: 'test', installAnchor, cwd: home }, pidFile, lateFile, options }
}

/**
 * Windows cannot stage these fixtures: there a descendant neither keeps the
 * inherited pipes open past the direct child's exit nor leads a group the run
 * can stop, so the drain's premise holds on POSIX alone. The drain itself is
 * platform-independent, and the mocked-child cases in operations.spec.ts cover
 * it everywhere.
 */
describe.skipIf(process.platform === 'win32')('a run with descendants', () => {
  it('settles a run whose pipes a descendant keeps open', async () => {
    const { context, pidFile, options } = fixture(DRAIN_CHILD, HOLDER_SCRIPT)
    const outcome = await runProfilePnpm(context, ['add', './held'], options)
    const descendant = await readPid(pidFile)
    expect(outcome).toMatchObject({ exitCode: 0 })
    expect(outcome.output).toContain('dsh: pnpm output was cut short after its process exited')
    // The descendant still holds the pipes, so the run settled under its drain bound instead of waiting for their end.
    expect(() => process.kill(descendant, 0)).not.toThrow()
  })

  it('surfaces an output consumer failure that the bounded drain cuts short', async () => {
    const { context, options } = fixture(DRAIN_CHILD, HOLDER_SCRIPT)
    const run = runProfilePnpm(context, ['add', './held'], {
      ...options,
      onOutput() { throw new Error('output destination closed') },
    })
    await expect(run).rejects.toThrow('output destination closed')
  })

  it('stops the whole tree of a stalled run before returning', async () => {
    const { context, pidFile, lateFile, options } = fixture(STALLED_CHILD, LATE_SCRIPT)
    const outcome = await runProfilePnpm(context, ['add', './stalled'], { ...options, idleTimeoutMs: 300 })
    const descendant = await readPid(pidFile)
    expect(outcome).toMatchObject({ timedOut: true })
    // The descendant is gone, so the marker it would have written 1.5s in never appears.
    expect(() => process.kill(descendant, 0)).toThrow()
    await sleep(2_000)
    expect(existsSync(lateFile)).toBe(false)
  })
})

it('waits for a run recorded by an exited operation before starting its own', async () => {
  const { context, lateFile, options } = fixture(
    // The run reports whether the recorded run had finished writing when it started.
    'console.log(require("node:fs").existsSync(process.env.DSH_LATE_FILE) ? "started after" : "started before")', '',
  )
  const orphan = spawn(process.execPath, ['-e', `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(lateFile)}, 'late') }, 500)`], {
    stdio: 'ignore',
  })
  onTestFinished(async () => {
    try { orphan.kill('SIGKILL') } catch (_alreadyExited) { /* The recorded run already exited, so there is nothing left to kill. */ }
    await awaitGone(orphan.pid as number)
  })
  const dir = join(context.home, 'profiles', 'test')
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  writeFileSync(join(dir, '.plugin-manager', 'run.json'), JSON.stringify({ pid: orphan.pid, grouped: false }))
  const outcome = await runProfilePnpm(context, ['list'], options)
  expect(outcome).toMatchObject({ exitCode: 0, output: 'started after\n' })
  expect(existsSync(join(dir, '.plugin-manager', 'run.json'))).toBe(false)
})

it('checks the entire named local archive batch before pnpm and installs it after an exact exemption', async () => {
  const home = mkdtempSync(join(tmpdir(), 'manager-archives-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'test')
  const installAnchor = join(home, 'package.json')
  writeFileSync(installAnchor, '{}\n')
  initProfile(dir, [])

  const packs = join(home, 'test packs')
  mkdirSync(packs)
  for (const [name, range, extension] of [['compatible', '*', 'tar.gz'], ['incompatible', '999.0.0', 'tgz']] as const) {
    const source = join(packs, name)
    mkdirSync(source)
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name, version: '1.0.0', engines: { dsh: range } }))
    packTestArchive(join(packs, `${name}.${extension}`), source)
  }
  const manifest = join(dir, 'package.json')
  const lockfile = join(dir, 'pnpm-lock.yaml')
  const sentinel = join(dir, 'node_modules', 'existing-package', 'sentinel')
  mkdirSync(join(dir, 'node_modules', 'existing-package'), { recursive: true })
  writeFileSync(sentinel, Buffer.from([0xff, 0x00, 0x0d, 0x0a]))
  writeFileSync(lockfile, "lockfileVersion: '9.0'\r\n\r\nimporters:\r\n  .: {}\r\n")
  const initialFiles = [manifest, lockfile, sentinel].map(file => ({ file, bytes: readFileSync(file) }))

  const invocationLog = join(home, 'pnpm-invocations')
  const pnpm = fileURLToPath(new URL('../../../../node_modules/pnpm/bin/pnpm.mjs', import.meta.url))
  const logger = `data:text/javascript,${encodeURIComponent(
    `import { appendFileSync } from 'node:fs'
if (process.argv[1] === ${JSON.stringify(pnpm)}) appendFileSync(${JSON.stringify(invocationLog)}, process.argv[2] + '\\n')`,
  )}`
  const context = { home, profile: 'test', installAnchor, cwd: home }
  const config = join(home, 'test.npmrc')
  writeFileSync(config, '')
  const options: PackageOperationOptions = {
    command: process.execPath, args: ['--expose-internals', '--import', logger, pnpm],
    execution: 'service', outputBytes: 8192, activateNewBundles: false,
    env: { npm_config_userconfig: config, npm_config_globalconfig: config },
  }
  const specs = ['test packs/compatible.tar.gz', 'file:test packs/incompatible.tgz'] as const
  const flags = ['--offline', '--ignore-scripts', `--store-dir=${join(home, 'store')}`, `--cache-dir=${join(home, 'cache')}`]

  for (const [operation, good, bad] of [
    ['add', join(packs, 'compatible.tar.gz'), 'file:./test packs/incompatible.tgz'],
    ['install', ...specs],
  ] as const) {
    const result = await runPluginCommand(context, [operation, good, bad, ...flags], options)
    expect(result).toMatchObject({
      exitCode: 1,
      incompatible: [{ name: 'incompatible', version: '1.0.0', runtimeVersion: getDshRuntimeVersion(), requirements: { 'engines.dsh': '999.0.0' } }],
    })
    expect(result.output).toContain('nothing was installed')
    expect(readFileSync(result.logPath, 'utf8')).toContain('incompatible@1.0.0')
    expect(existsSync(invocationLog)).toBe(false)
    for (const { file, bytes } of initialFiles) expect(readFileSync(file)).toEqual(bytes)
    for (const name of ['compatible', 'incompatible']) expect(existsSync(join(dir, 'node_modules', name))).toBe(false)
  }

  writeFileSync(join(dir, 'compatibility.json'), JSON.stringify({ 'incompatible@1.0.0': [getDshRuntimeVersion()] }))
  const installed = await runPluginCommand(context, ['install', ...specs, ...flags], options)
  expect(installed.exitCode, installed.output).toBe(0)
  expect(readFileSync(invocationLog, 'utf8')).toBe('install\n')
  const dependencies = readProfileManifest('dsh', dir).dependencies
  for (const [name, extension] of [['compatible', 'tar.gz'], ['incompatible', 'tgz']] as const) {
    expect(JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8'))).toMatchObject({ name, version: '1.0.0' })
    const recorded = dependencies?.[name]
    expect(recorded).toMatch(/^file:/)
    expect(resolve(dir, recorded?.slice('file:'.length) ?? '')).toBe(join(packs, `${name}.${extension}`))
  }
  expect(readFileSync(lockfile, 'utf8')).toContain('test packs/incompatible.tgz')
})
