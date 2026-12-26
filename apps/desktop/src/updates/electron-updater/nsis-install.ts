/** Hands verified full NSIS installers to Windows before requesting Electron shutdown. */
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { autoUpdater as electronAutoUpdater } from 'electron'
import type { AppUpdater } from 'electron-updater'
import type { AppAdapter } from 'electron-updater/out/AppAdapter.js'
import type { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper.js'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js'

/** The installer or elevation helper started and Electron's quit notification or request threw. */
export const NSIS_INSTALL_QUIT_FAILED = 'DESKTOP_UPDATE_NSIS_QUIT_FAILED'

/** Members of electron-updater 6.8.9 that own the NSIS process handoff. */
interface NsisInstallOwner {
  readonly app: AppAdapter
  readonly downloadedUpdateHelper: DownloadedUpdateHelper | null
  quitAndInstallCalled: boolean
  spawnLog(command: string, args: string[]): Promise<boolean>
}

async function spawnInstaller(owner: NsisInstallOwner, installer: string, args: string[], needsElevation: boolean): Promise<boolean> {
  const elevate = (): Promise<boolean> => owner.spawnLog(join(process.resourcesPath, 'elevate.exe'), [installer, ...args])
  if (needsElevation) return elevate()
  try {
    return await owner.spawnLog(installer, args)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error
      && (error.code === 'UNKNOWN' || error.code === 'EACCES')) return elevate()
    throw error
  }
}

/**
 * Start the confirmed installer and then request Electron shutdown.
 * The coordinator serializes the handoff with cache changes and invokes it after restoring and verifying the same updater's installer.
 * @param updater - The NSIS updater holding the verified full installer and the owning AppAdapter.
 * @returns After the installer or elevation helper starts and Electron's quit request is issued.
 * @throws On launch failure the cached installer can be retried. NSIS_INSTALL_QUIT_FAILED means launch succeeded and only shutdown failed.
 */
export async function launchCachedNsisUpdate(updater: AppUpdater): Promise<void> {
  if (!(updater instanceof NsisUpdater)) {
    throw new HarnessError('Windows installer handoff requires the NSIS updater', 'DESKTOP_UPDATE_NSIS_UNSUPPORTED')
  }
  const owner = updater as object as NsisInstallOwner
  if (owner.quitAndInstallCalled) {
    throw new HarnessError('Windows installer handoff is already active', 'DESKTOP_UPDATE_NSIS_HANDOFF_ACTIVE')
  }
  const helper = owner.downloadedUpdateHelper
  const installer = helper?.file
  const download = helper?.downloadedFileInfo
  if (installer == null || download == null || helper?.packageFile !== null || !isAbsolute(installer)
    || dirname(installer) !== helper.cacheDirForPendingUpdate || basename(installer) !== download.fileName
    || extname(installer).toLowerCase() !== '.exe') {
    throw new HarnessError('Windows installer handoff requires a prepared full installer', 'DESKTOP_UPDATE_NSIS_NOT_READY')
  }

  const args = ['--updated', '/S', '--force-run']
  if (updater.installDirectory) args.push('/D=' + updater.installDirectory)
  owner.quitAndInstallCalled = true
  let started: boolean
  try {
    started = await spawnInstaller(owner, installer, args, download.isAdminRightsRequired)
  } catch (error) {
    owner.quitAndInstallCalled = false
    const message = error instanceof Error ? error.message : 'Could not start the Windows update installer'
    throw new HarnessError(message, 'DESKTOP_UPDATE_NSIS_LAUNCH_FAILED', { cause: error })
  }

  if (!started) {
    owner.quitAndInstallCalled = false
    throw new HarnessError('Windows installer process did not start', 'DESKTOP_UPDATE_NSIS_LAUNCH_FAILED')
  }

  const quitFailures: unknown[] = []
  try {
    electronAutoUpdater.emit('before-quit-for-update')
  } catch (error) {
    quitFailures.push(error)
  }
  try {
    // BaseUpdater delegates quit to its AppAdapter, which owns the application lifecycle.
    owner.app.quit()
  } catch (error) {
    quitFailures.push(error)
  }
  if (quitFailures.length > 0) {
    // Preserve both Electron failures when notification and quit throw independently.
    const cause = quitFailures.length === 1 ? quitFailures[0] : quitFailures
    throw new HarnessError('Windows installer started but Electron could not complete the quit handoff', NSIS_INSTALL_QUIT_FAILED, { cause })
  }
}
