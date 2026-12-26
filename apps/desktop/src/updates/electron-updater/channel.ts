/** Channel policy applied after electron-updater's channel setter. */
import type { AppUpdater } from 'electron-updater'

/**
 * Select an operator-managed or GitHub version channel while preventing downgrades.
 * Official stable, develop and nightly feeds accept prereleases; GitHub latest remains stable-only.
 * @param updater - Updater whose prior operations have settled.
 * @param channel - Selected distribution channel.
 */
export function selectUpdateChannel(updater: AppUpdater, channel: string): void {
  updater.channel = channel
  // The library channel setter enables downgrades.
  updater.allowDowngrade = false
  updater.allowPrerelease = channel !== 'latest'
}
