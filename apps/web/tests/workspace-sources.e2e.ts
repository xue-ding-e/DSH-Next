/** Exercises saved source directories through the shipped browser and Host services. */
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { expect, it } from 'vitest'
import { acknowledgeReloadConnectionLoss, launchWebScaffold, watchConsole, webSnapshotMode, workspaceMainDirectory } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/standard-dsh-doc/session.v4.jsonl', import.meta.url))

it.skipIf(webSnapshotMode() === 'record')('saves source folders, changes the primary directory and restores them after reload', async () => {
  const scaffold = await launchWebScaffold({
    replayFixture: FIXTURE, replayChildFixtures: [FIXTURE], compareReplaySession: false, paceMs: 5,
  })
  const browser = await chromium.launch()
  try {
    const secondary = join(scaffold.workspaceCwd, 'secondary')
    await mkdir(secondary)
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl)
    await connectFreshWorkspace(page, scaffold.workspaceCwd, 'primary')
    const primary = await scaffold.ctx.workspaceRegistry.resolveByPath(join(scaffold.workspaceCwd, 'primary'))
    if (primary === undefined) throw new Error('Workspace was not adopted')
    const originalPath = workspaceMainDirectory(scaffold, primary)
    await expect.poll(() => primary.sessionIds).toHaveLength(1)
    const originalId = primary.sessionIds[0]
    if (originalId === undefined) throw new Error('Workspace has no initial Session')
    const row = page.locator(`[data-row-key="workspace:${primary.id}"]`)
    await row.hover()
    await row.getByRole('button', { name: 'Workspace actions for primary', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Edit workspace…', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Edit workspace', exact: true })
    await editor.getByRole('button', { name: 'Add folder', exact: true }).click()
    const picker = page.getByRole('dialog', { name: 'Select folder', exact: true })
    await picker.getByRole('button', { name: 'Edit path', exact: true }).click()
    const pathInput = picker.getByRole('textbox', { name: 'Edit path', exact: true })
    await pathInput.fill(secondary)
    await page.keyboard.press('Enter')
    await pathInput.waitFor({ state: 'detached' })
    await picker.getByRole('button', { name: 'Open', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    await editor.locator('[data-project-folder]').nth(1).getByRole('button', { name: 'Set as main folder', exact: true }).click()
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    await expect.poll(() => scaffold.ctx.workspaceRegistry.environments.require(primary.defaultEnvironmentId)
      .resources.map(resource => resource.path)).toEqual([secondary, originalPath])
    expect(primary.sourcePaths).toEqual([secondary, originalPath])
    expect(workspaceMainDirectory(scaffold, primary)).toBe(secondary)
    await expect.poll(() => primary.sessionIds, { timeout: 10_000 }).toHaveLength(2)
    const createdId = primary.sessionIds.find(id => id !== originalId)
    if (createdId === undefined) throw new Error('New main directory has no Session')
    const active = page.locator(`[data-conversation-session="${createdId}"]`)
    await active.waitFor({ timeout: 10_000 })
    const creation = page.waitForResponse('**/api/session/create')
    await row.hover()
    await row.getByRole('button', { name: 'New session in primary', exact: true }).click()
    expect((await creation).request().postDataJSON()).toHaveProperty('payload.args.request.sessionId', createdId)
    await active.waitFor({ timeout: 10_000 })
    expect(scaffold.ctx.workspaceRegistry.resolveBySession(createdId)?.id).toBe(primary.id)
    // Folder permissions are refreshed at the start of each turn, including for existing Sessions.
    for (const [sessionId, cwd, other] of [[originalId, originalPath, secondary], [createdId, secondary, originalPath]] as const) {
      const settled = scaffold.whenTurnSettled()
      await expect(scaffold.ctx.sessionController.prompt({
        sessionId, requestId: brandString<SessionRequestId>(randomUUID()), mode: 'queue', content: [{ type: 'text', text: 'Reply READY.' }],
      }, new AbortController().signal)).resolves.toEqual({ accepted: true })
      expect(await settled).toBe(sessionId)
      const session = scaffold.ctx.sessions.get(sessionId)
      if (session === undefined) throw new Error('Workspace Session disappeared')
      expect(session.header.cwd).toBe(cwd)
      expect(scaffold.ctx.sandboxPolicy.resolve({ session })).toMatchObject({
        mode: 'workspace-write', workspaceRoot: cwd, additionalWritableRoots: [other],
      })
    }
    const warningStart = tripwire.warnings.length
    await page.reload()
    await row.waitFor()
    await row.hover()
    await row.getByRole('button', { name: 'Workspace actions for primary', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Edit workspace…', exact: true }).click()
    const main = editor.locator('[data-project-folder]').filter({ has: page.getByTitle(secondary, { exact: true }) })
    await main.getByText('Main folder', { exact: true }).waitFor()
    expect(await editor.getByText('Main folder', { exact: true }).count()).toBe(1)
    const evidence = join(scaffold.workspaceCwd, 'desktop-interactions')
    await mkdir(evidence, { recursive: true })
    await page.screenshot({ path: join(evidence, 'workspace-edit.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: join(evidence, 'workspace-edit-narrow.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 1680, height: 1000 })
    const lightBackground = await editor.evaluate(element => getComputedStyle(element).backgroundColor)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => editor.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(lightBackground)
    await page.screenshot({ path: join(evidence, 'workspace-edit-dark.png'), animations: 'disabled' })
    await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  } finally {
    await browser.close()
    await scaffold.close()
  }
})
