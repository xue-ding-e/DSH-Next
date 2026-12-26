/**
 * Probe the external tools a packaging run will shell out to, before it starts.
 *
 * The packaging sequence reaches its first archive step minutes in, and its
 * first installer step later still, so a tool that is absent or behaves
 * differently than the scripts assume wastes a whole run. Each probe here
 * exercises the specific behaviour the run depends on rather than merely
 * checking that the executable resolves.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { nativeBuildEnvironment } from './native-package-builds.mjs'
import { scrubWindowsSigningEnvironment } from './windows-sign.mjs'

const run = promisify(execFile)

/** One tool the packaging run requires, and what went wrong with it. */
export interface DesktopToolchainProbeFailure {
  readonly tool: string
  readonly detail: string
}

async function probeTar(): Promise<string | undefined> {
  // GNU tar reads the colon in an absolute Windows path as a remote-host separator, which the
  // release scripts avoid by running beside the archive; this probe confirms the archive reader works there.
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tar-probe-'))
  try {
    const member = join(directory, 'probe.txt')
    await writeFile(member, 'probe\n')
    const archive = join(directory, 'probe.tar.gz')
    await run('tar', ['-czf', basename(archive), basename(member)], { cwd: directory, windowsHide: true, timeout: 20_000 })
    const listed = await run('tar', ['-tzf', basename(archive)], { cwd: dirname(archive), windowsHide: true, timeout: 20_000 })
    if (!listed.stdout.includes('probe.txt')) return `tar listed ${JSON.stringify(listed.stdout)} instead of the archived member`
    return undefined
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function probeWindowsInstallerToolchain(environment: NodeJS.ProcessEnv): Promise<DesktopToolchainProbeFailure[]> {
  const failures: DesktopToolchainProbeFailure[] = []
  try {
    await run('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; if ($PSVersionTable.PSVersion.Major -lt 7) { throw "PowerShell 7 or newer is required" }; Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1" -ErrorAction Stop; Get-Command Get-AuthenticodeSignature -ErrorAction Stop | Out-Null'],
    { env: scrubWindowsSigningEnvironment(environment), windowsHide: true, timeout: 20_000 })
  }
  catch (error) {
    failures.push({ tool: 'pwsh', detail: `PowerShell 7 with Authenticode support must be available on PATH: ${error instanceof Error ? error.message : String(error)}` })
  }
  const programFiles = environment['ProgramFiles(x86)']
  const vswhere = programFiles === undefined
    ? undefined
    : join(programFiles, 'Microsoft Visual Studio/Installer/vswhere.exe')
  if (vswhere === undefined) {
    failures.push({ tool: 'vswhere', detail: 'ProgramFiles(x86) is not set, so Visual Studio cannot be located' })
  }
  else {
    try {
      const located = await run(vswhere, ['-latest', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
      { windowsHide: true, timeout: 30_000 })
      if (located.stdout.trim() === '') {
        failures.push({ tool: 'vswhere', detail: 'Visual Studio C++ build tools are not installed, so the installer helper cannot compile' })
      }
    }
    catch (error) {
      failures.push({ tool: 'vswhere', detail: error instanceof Error ? error.message : String(error) })
    }
  }
  // NSIS needs the x86 helper even when the application is built with the ARM64 toolchain.
  if (process.platform === 'win32' && environment.DSH_DESKTOP_TARGET_ARCH !== undefined) {
    try {
      nativeBuildEnvironment(environment.DSH_DESKTOP_TARGET_ARCH, scrubWindowsSigningEnvironment(environment))
    } catch (error) {
      failures.push({ tool: 'MSVC', detail: error instanceof Error ? error.message : String(error) })
    }
  }
  return failures
}

// The first CLI invocation on a fresh Windows account may initialize the SDK before reporting its version.
const SDK_STARTUP_TIMEOUT_MS = 120_000

async function probeWindowsCuaSdk(environment: NodeJS.ProcessEnv): Promise<DesktopToolchainProbeFailure[]> {
  const tool = 'dotnet'
  const env = {
    ...scrubWindowsSigningEnvironment(environment),
    DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    DOTNET_NOLOGO: 'true',
  }
  try {
    const { stdout } = await run(tool, ['--version'], { env, windowsHide: true, timeout: SDK_STARTUP_TIMEOUT_MS })
    const major = /^([0-9]+)\./u.exec(stdout.trim())?.[1]
    if (major !== undefined && Number(major) >= 10) return []
    return [{ tool, detail: 'Windows Computer Use packaging requires .NET SDK 10 or later on PATH' }]
  } catch (error) {
    if (error instanceof Error && 'killed' in error && error.killed === true) {
      return [{ tool, detail: `dotnet --version did not finish within ${SDK_STARTUP_TIMEOUT_MS} ms. Check SDK initialization.` }]
    }
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [{ tool, detail: 'dotnet was not found on PATH. Install .NET SDK 10 or later.' }]
    }
    return [{ tool, detail: `Cannot determine the selected .NET SDK version: ${error instanceof Error ? error.message : String(error)}` }]
  }
}

/**
 * Probe every external tool one packaging run needs.
 * @param platform - Target platform; a Windows target already requires a Windows build host.
 * @param environment - Packaging environment used to locate Windows tooling.
 * @returns Every probe that failed, empty when the host can run the packaging sequence.
 */
export async function probeDesktopToolchain(
  platform: 'darwin' | 'win32' | 'linux',
  environment: NodeJS.ProcessEnv = process.env,
): Promise<readonly DesktopToolchainProbeFailure[]> {
  const failures: DesktopToolchainProbeFailure[] = []
  const tar = await probeTar()
  if (tar !== undefined) failures.push({ tool: 'tar', detail: tar })
  if (platform === 'win32') {
    failures.push(...await probeWindowsInstallerToolchain(environment), ...await probeWindowsCuaSdk(environment))
  }
  return failures
}

/**
 * Probe the toolchain and fail with every problem the host has.
 * @param platform - Target platform; a Windows target already requires a Windows build host.
 * @param environment - Packaging environment used to locate Windows tooling.
 * @returns Resolves when every probe passes.
 */
export async function requireDesktopToolchain(
  platform: 'darwin' | 'win32' | 'linux',
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const failures = await probeDesktopToolchain(platform, environment)
  if (failures.length === 0) return
  throw new Error(`desktop package: the build host cannot run this packaging sequence:\n${
    failures.map(failure => `  ${failure.tool}: ${failure.detail}`).join('\n')}`)
}
