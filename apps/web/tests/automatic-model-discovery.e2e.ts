/** An open Session selector follows its gateway's catalog without a settings save. */
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Browser } from 'playwright'
import { expect, it } from 'vitest'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold, readPersistedEvents, seedSession, webSnapshotMode,
} from './scaffold.ts'
import type { WebScaffold } from './scaffold.ts'
import { newEnglishPage, openSettings } from './support.ts'

const SEED = new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url)
const EXPECTED = fileURLToPath(new URL('../../../snapshots/web/automatic-model-discovery/menu.expected.md', import.meta.url))
const EFFORT_EXPECTED = fileURLToPath(new URL('../../../snapshots/web/automatic-model-discovery/effort.expected.md', import.meta.url))
const provider = 'session-gateway'
const released = {
  id: 'new-release', display_name: 'New release',
  modalities: { input: ['text', 'image'] },
  reasoning_levels: ['low', 'high', 'max'],
}
const mode = webSnapshotMode()

it.skipIf(mode === 'record')('keeps advertised capabilities when a model is discovered automatically or adopted in settings', async () => {
  let published = false
  const gateway = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/v1/models') {
      response.writeHead(404).end()
      return
    }
    const data = [{ id: 'available', display_name: 'Available model' }]
    if (published) data.push(released)
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }))
  })
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  try {
    const listening = once(gateway, 'listening')
    gateway.listen(0, '127.0.0.1')
    await listening
    const address = gateway.address()
    if (address === null || typeof address === 'string') throw new Error('Expected a gateway port')
    scaffold = await launchWebScaffold()
    const web = scaffold
    const baseURL = `http://127.0.0.1:${address.port}/v1`
    await web.ctx.settings.update('llm-pi-ai', { providers: {
      [provider]: {
        displayName: 'Session gateway',
        api: 'openai-completions',
        baseURL,
        modelDiscovery: { refreshIntervalMs: 100 },
      },
    } })
    const session = await seedSession(web, await readFile(SEED, 'utf8'), 'automatic-model-discovery-session')

    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    await page.goto(web.authenticatedUrl, { waitUntil: 'load' })
    const group = page.getByRole('treeitem').first()
    await group.waitFor()
    if (await group.getAttribute('aria-expanded') === 'false') await group.click()
    await page.getByRole('treeitem').nth(1).click()
    await page.getByText('DONE', { exact: true }).waitFor()
    await page.getByRole('button', { name: /^Select model, current/ }).click()
    await page.getByRole('menuitem', { name: /^Model\b/ }).click()
    await page.getByRole('menuitemradio', { name: 'Available model', exact: true }).waitFor()
    const updated = page.getByRole('menuitemradio', { name: 'New release', exact: true })
    expect(await updated.count()).toBe(0)
    published = true
    await updated.waitFor()
    const menu = await captureStableAria(page, '[data-model-menu]', web.workspaceCwd)
    await compareOrRefreshGolden(EXPECTED, menu, mode)
    await updated.click()
    await expect.poll(async () => (await readPersistedEvents(web, session))
      .filter(event => event.type === 'model/selection').at(-1)?.data)
      .toMatchObject({ provider, model: released.id })
    const resolveReleasedModel = () => web.ctx.llm.resolveModelInfo(provider, released.id)
    const availableEfforts = async () => (await resolveReleasedModel()).reasoning?.efforts.map(effort => effort.id)
    expect(await availableEfforts()).toEqual(['low', 'high', 'max'])

    // A profile saved by an older editor may know the model ID but omit its capabilities.
    await web.ctx.settings.update('llm-pi-ai', { providers: {
      [provider]: {
        modelDiscovery: false,
        models: [{ id: 'available', name: 'Available model' }, { id: released.id, name: released.display_name }],
      },
    } })
    expect(await availableEfforts()).toBeUndefined()
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'Models', exact: true }).click()
    await settings.getByRole('button', { name: /^Edit Session gateway/ }).click()
    await settings.getByRole('button', { name: 'Fetch available models', exact: true }).click()
    await page.getByRole('dialog', { name: 'Choose models', exact: true })
      .getByRole('button', { name: 'Update list', exact: true }).click()
    await settings.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect.poll(availableEfforts).toEqual(['low', 'high', 'max'])
    expect((await resolveReleasedModel()).inputModalities).toEqual(['text', 'image'])
    await settings.getByRole('button', { name: 'Fetch available models', exact: true }).waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: /^Select model, current New release/ }).click()
    await page.getByRole('menuitem', { name: /^Effort/ }).click()
    const max = page.getByRole('menuitemradio', { name: 'Max', exact: true })
    await max.waitFor()
    const effortMenu = await captureStableAria(page, '[data-model-menu]', web.workspaceCwd)
    await compareOrRefreshGolden(EFFORT_EXPECTED, effortMenu, mode)
    await max.click()
    await expect.poll(async () => (await readPersistedEvents(web, session))
      .filter(event => event.type === 'model/selection').at(-1)?.data)
      .toMatchObject({ provider, model: released.id, reasoningEffort: 'max' })
  } finally {
    try {
      try { await browser?.close() }
      finally { await scaffold?.close() }
    } finally {
      if (gateway.listening) await new Promise<void>((resolve, reject) => {
        gateway.close((error) => { if (error === undefined) resolve(); else reject(error) })
        gateway.closeAllConnections()
      })
    }
  }
}, 120_000)
