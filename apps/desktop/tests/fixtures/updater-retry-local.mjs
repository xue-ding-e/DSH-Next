/** Load the original packaged main entry after capturing local protocol registrations. */
import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const registrations = []
app.setAsDefaultProtocolClient = protocol => {
  registrations.push(protocol)
  return true
}
Object.defineProperty(globalThis, 'dshQualificationProtocolRegistrations', { value: registrations })
const archive = join(process.resourcesPath, 'qualification-source', 'app.asar')
const manifest = JSON.parse(readFileSync(join(archive, 'package.json'), 'utf8'))
app.setAppPath(archive)
await import(pathToFileURL(join(archive, manifest.main)).href)
