/** Resolve a separately owned Next data root before either Desktop or CLI accesses a profile. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { cp, lstat, realpath, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, parse, relative, resolve, sep, dirname } from 'node:path'
import { canonicalizeWatchPath, expandHomePath } from '@deepseek-ai/dsh-home-paths'
import { NEXT_DESKTOP_IDENTITY } from './next-distribution.ts'

/**
 * Resolve the Next-only data root; no existing upstream data is read, copied, or modified.
 * @param userHome Operating-system user home.
 * @param configured Explicit DSH_NEXT_HOME; absent or blank selects the separate default root.
 * @returns Absolute Next data root, rejecting the upstream home and filesystem root.
 */
export function nextDesktopHome(userHome: string, configured?: string): string {
  const value = configured?.trim()
  if (value && !isAbsolute(value)) throw new HarnessError('Next desktop: DSH_NEXT_HOME must be absolute', 'DESKTOP_NEXT_HOME_INVALID')
  const target = resolve(value || join(userHome, NEXT_DESKTOP_IDENTITY.homeDirectory))
  const upstream = resolve(userHome, '.dsh')
  const withinUpstream = relative(upstream, target)
  if (target === parse(target).root || withinUpstream === ''
    || (withinUpstream !== '..' && !withinUpstream.startsWith(`..${sep}`) && !isAbsolute(withinUpstream))) {
    throw new HarnessError('Next desktop: use a separate data directory, not the upstream Harness home', 'DESKTOP_NEXT_HOME_CONFLICT')
  }
  return target
}

/** Copy the old Harness data once, preserving the source for rollback and recovery. */
async function migrateUpstreamHome(upstream: string, target: string): Promise<void> {
  let sourceExists = false
  try {
    sourceExists = (await lstat(upstream)).isDirectory()
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
  }
  if (!sourceExists) return
  try {
    await lstat(target)
    return
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
  }
  const staging = `${target}.migration-${process.pid}-${randomUUID()}`
  try {
    await cp(upstream, staging, {
      recursive: true,
      force: false,
      filter: (source) => {
        const relativePath = relative(upstream, source)
        const root = relativePath.split(sep, 1)[0]
        return root !== 'cache' && root !== 'dsh-runtimes'
      },
    })
    let delay = 50
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(staging, target)
        break
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        if (!['EACCES', 'EBUSY', 'EPERM'].includes(String(code)) || attempt >= 8) throw error
        await new Promise(resolvePromise => setTimeout(resolvePromise, delay))
        delay = Math.min(delay * 2, 500)
      }
    }
    // CLI stdout belongs to command output, including machine-readable responses.
    console.error(`Next desktop: migrated existing Harness data to ${target}`)
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    try {
      await lstat(target)
      return
    } catch (targetError) {
      if (!(targetError instanceof Error) || !('code' in targetError) || targetError.code !== 'ENOENT') throw targetError
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new HarnessError(`Next desktop: failed to migrate existing Harness data: ${detail}`, 'DESKTOP_NEXT_HOME_MIGRATION', { cause: error })
  }
}

/** Reject unresolved link ancestors instead of treating their target as an ordinary missing suffix. */
async function canonicalDataRoot(path: string): Promise<string> {
  let ancestor = resolve(path)
  while (true) {
    let linked = false
    try { linked = (await lstat(ancestor)).isSymbolicLink() }
    catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
      const parent = dirname(ancestor)
      if (parent === ancestor) throw error
      ancestor = parent
      continue
    }
    if (linked) {
      try { await realpath(ancestor) }
      catch (error) {
        throw new HarnessError('Next desktop: a separate data directory requires resolvable link ancestors',
          'DESKTOP_NEXT_HOME_UNRESOLVED', { cause: error })
      }
    }
    return canonicalizeWatchPath(path)
  }
}

/**
 * Canonicalize existing ancestors before choosing a data root, including Windows junctions.
 * No profile contents are read or copied. Ancestors of an official root are protected too.
 * @param userHome Operating-system home.
 * @param configured Explicit DSH_NEXT_HOME.
 * @param upstreamHome Inherited upstream DSH_HOME, before the caller maps the Next child environment.
 * @param installationRoot Actual application installation, which replacement or uninstall removes.
 * @returns Separate canonical Next root, including a not-yet-created suffix.
 */
export async function resolveNextDesktopHome(
  userHome: string, configured?: string, upstreamHome?: string, installationRoot?: string,
): Promise<string> {
  const target = await canonicalDataRoot(nextDesktopHome(userHome, configured))
  const protectedRoots = [join(userHome, '.dsh')]
  if (installationRoot !== undefined) protectedRoots.push(installationRoot)
  if (upstreamHome?.trim()) protectedRoots.push(resolve(expandHomePath(upstreamHome)))
  const contains = (parent: string, child: string): boolean => {
    const suffix = relative(parent, child)
    return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))
  }
  for (const root of protectedRoots) {
    const upstream = await canonicalDataRoot(root)
    if (contains(upstream, target) || contains(target, upstream)) {
      throw new HarnessError('Next desktop: use a separate data directory, not the upstream Harness home', 'DESKTOP_NEXT_HOME_CONFLICT')
    }
  }
  return target
}

/**
 * Map only a verified Next process to its own root, preserving the original upstream root in children.
 * Internal markers let a nested dsh-next command retain the same protection without mistaking its
 * parent's mapped DSH_HOME for an upstream configuration. They never establish product identity.
 * A missing default Next root receives the initial upstream copy; explicit roots skip that transfer.
 * Transfer diagnostics use stderr so CLI stdout remains available to the command.
 * @param userHome Operating-system home.
 * @param environment Parent environment, not modified.
 * @param installationRoot Actual application installation directory.
 * @returns Child environment with a canonical separate home and original upstream ownership.
 */
export async function nextDesktopEnvironment(
  userHome: string, environment: NodeJS.ProcessEnv, installationRoot?: string,
): Promise<NodeJS.ProcessEnv> {
  const inheritedNext = environment.DSH_NEXT_ACTIVE_HOME !== undefined
    && environment.DSH_HOME === environment.DSH_NEXT_ACTIVE_HOME
    && environment.DSH_NEXT_UPSTREAM_HOME !== undefined
  const upstream = (inheritedNext ? environment.DSH_NEXT_UPSTREAM_HOME : environment.DSH_HOME)?.trim()
    || join(userHome, '.dsh')
  const root = await resolveNextDesktopHome(userHome, environment.DSH_NEXT_HOME, upstream, installationRoot)
  if (!environment.DSH_NEXT_HOME?.trim()) await migrateUpstreamHome(upstream, root)
  return { ...environment, DSH_HOME: root, DSH_NEXT_ACTIVE_HOME: root, DSH_NEXT_UPSTREAM_HOME: upstream }
}

/**
 * Resolve the actual package root, never guessing identity from an old installation folder.
 * @param executable Installed Electron executable path.
 * @param platform Runtime platform.
 * @returns Directory the native installer may replace or delete.
 */
export function nextDesktopInstallRoot(executable: string, platform: string): string {
  return platform === 'darwin' ? dirname(dirname(dirname(executable))) : dirname(executable)
}
