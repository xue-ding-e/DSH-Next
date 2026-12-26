/** Update channels for official Desktop settings and Next packages. */
import type { DesktopUpdatePreferences } from './settings-file.ts'

/** Update channel identifier (`stable`, `develop` or `nightly`). */
export type DesktopUpdateChannel = DesktopUpdatePreferences['channel']

/**
 * Validate the GitHub feed sealed into the Next package.
 * The standalone CLI entry bundles this module without a version parser.
 * @param version Version from the packaged application manifest.
 * @param packagedChannel Channel from the packaged application manifest.
 * @returns The first prerelease identifier, or `latest` for a stable version.
 */
export function nextDesktopUpdateChannel(version: unknown, packagedChannel: unknown): string {
  const match = typeof version === 'string'
    ? /^\d+\.\d+\.\d+(?:-([0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version)
    : null
  const channel = match?.[1] ?? 'latest'
  if (match === null || /^\d+$/u.test(channel) || packagedChannel !== channel) {
    throw /* plain-error: Prebuild metadata must agree before workspace libraries are available. */ new Error('desktop update: Next channel must match the packaged version')
  }
  return channel
}
