/** Exercise the two emitted launchers with only files from their respective installation locations. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { NEXT_DESKTOP_IDENTITY } from '../../apps/desktop/src/next-distribution.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'next command fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const resources = join(root, 'resources')
  const home = join(root, 'home')
  const nextHome = join(root, 'next')
  mkdirSync(home)
  const env = { HOME: home, USERPROFILE: home, DSH_NEXT_HOME: nextHome, SystemRoot: process.env.SystemRoot }
  const run = (entry, ...args) => execFileSync(process.execPath, [entry, ...args], {
    env, cwd: root, encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: 'pipe',
  })
  return { resources, nextHome, run }
}

test('the emitted Next bootstrap reaches the shared CLI without sibling chunks', t => {
  const { resources, nextHome, run } = fixture(t)
  const app = join(resources, 'app.asar')
  const cli = join(app, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib')
  const entry = join(app, 'lib/next-cli-entry.js')
  mkdirSync(join(app, 'lib'), { recursive: true })
  mkdirSync(cli, { recursive: true })
  const identity = NEXT_DESKTOP_IDENTITY
  writeFileSync(join(app, 'package.json'), JSON.stringify({
    type: 'module', name: identity.packageName, productName: identity.productName, version: '1.0.0',
    dshDesktopAppId: identity.appId, dshDesktopUpdateChannel: 'latest',
    dshNext: { schemaVersion: 1, repository: identity.repository, repositoryId: identity.repositoryId, updateMode: 'auto' },
  }))
  writeFileSync(join(cli, 'package.json'), '{"type":"module"}\n')
  writeFileSync(join(cli, 'cli.js'),
    'export function runDesktopCliEntry() { console.log(JSON.stringify([process.argv.slice(2), process.env.DSH_HOME])) }\n')
  copyFileSync(new URL('../../apps/desktop/lib/next-cli-entry.js', import.meta.url), entry)
  assert.deepEqual(JSON.parse(run(entry, '--version')), [['--version'], nextHome])
})

test('the copied command manager can reject an unknown request without loading an adjacent bundle', t => {
  const { resources, run } = fixture(t)
  const cli = join(resources, 'runtime/cli')
  mkdirSync(cli, { recursive: true })
  const entry = join(cli, 'command-manager.js')
  writeFileSync(join(cli, 'package.json'), '{"type":"module"}\n')
  copyFileSync(new URL('../../apps/desktop/lib/command-manager-entry.js', import.meta.url), entry)
  const response = JSON.parse(run(entry, 'invalid-operation'))
  assert.equal(response.ok, false)
  assert.equal(response.code, 'EINVAL')
})
