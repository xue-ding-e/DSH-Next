/** Build the Windows x64 capture helper with the release toolchain and verify its packaged layout. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { nativeBuildEnvironment } from '../../apps/desktop/scripts/native-package-builds.mjs'
import { verifyAppCastHelper } from '../../apps/desktop/scripts/verify-app-cast-helper.ts'

const arch = 'x64'
const project = resolve(import.meta.dirname, '../../packages/computer-use/app-cast')
const kit = join(project, 'node_modules/@deepseek-ai/libreoffice-kit/package.json')
const version = JSON.parse(readFileSync(kit, 'utf8')).version
const root = mkdtempSync(join(tmpdir(), 'next-app-cast-'))
try {
  const output = join(root, 'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64')
  execFileSync(process.execPath, [join(project, 'native/build.mjs'), '--arch', arch, '--output-directory', output], {
    cwd: project, env: nativeBuildEnvironment(arch), stdio: 'inherit', windowsHide: true,
  })
  verifyAppCastHelper(root, arch, version)
  console.log('Verified Windows x64 app-cast helper for LibreOffice Kit ' + version)
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
