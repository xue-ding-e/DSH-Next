/** Next-only terminal bootstrap; resolve isolated data before loading the shared CLI. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nextDesktopDistribution } from './next-distribution.ts'
import { nextDesktopEnvironment, nextDesktopInstallRoot } from './next-profile.ts'

function isDesktopCli(module: unknown): module is { runDesktopCliEntry: () => Promise<void> } {
  return typeof module === 'object' && module !== null
    && 'runDesktopCliEntry' in module && typeof module.runDesktopCliEntry === 'function'
}

const application = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest: unknown = JSON.parse(await readFile(join(application, 'package.json'), 'utf8'))
if (nextDesktopDistribution(manifest) === undefined) throw new HarnessError('Next CLI: a marked Next desktop package is required', 'DESKTOP_NEXT_IDENTITY_INVALID')
Object.assign(process.env, await nextDesktopEnvironment(homedir(), process.env, nextDesktopInstallRoot(process.execPath, process.platform)))
const entry = join(application, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
process.argv[1] = entry
const cli: unknown = await import(pathToFileURL(entry).href)
if (!isDesktopCli(cli)) throw new HarnessError('Next CLI: missing shared CLI entry', 'DESKTOP_NEXT_CLI_ENTRY_INVALID')
await cli.runDesktopCliEntry()
