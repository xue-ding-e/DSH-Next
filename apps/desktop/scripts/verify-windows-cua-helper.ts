/** Verify the Windows CUA executable in the copied Desktop runtime. */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { WINDOWS_CUA_RUNTIME_FILES } from '../../../scripts/cua-helper/windows-runtime-files.ts'

/**
 * @param root - Materialized Desktop runtime containing node_modules.
 * @param arch - Installer target architecture.
 * @throws If the provider is missing its executable, configuration or local runtime dependencies.
 */
export function verifyWindowsCuaHelper(root: string, arch: 'arm64' | 'x64'): void {
  const directory = join(root, 'node_modules/@deepseek-ai/dsh-cua-windows/native/bin', `win-${arch}`)
  for (const file of WINDOWS_CUA_RUNTIME_FILES) {
    const helper = join(directory, file)
    if (!lstatSync(helper, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`desktop runtime: expected a regular file at ${helper}; check the Windows CUA provider tarball in the package set`)
    }
  }
}
