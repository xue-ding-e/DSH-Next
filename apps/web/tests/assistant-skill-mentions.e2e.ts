/** Skill references in a recorded answer open the Session's skill and prepare an editable follow-up. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import type { ReplayOverrideDoc } from '@deepseek-ai/dsh-llm-replay'
import type {} from '@deepseek-ai/dsh-skill'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const DIR = fileURLToPath(new URL('../../../snapshots/web/assistant-skill-mentions', import.meta.url))
const MODE = webSnapshotMode()
const FOLLOW_UP: ReplayOverrideDoc = [{
  kind: 'chunks',
  chunks: [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Review complete.' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Review complete.' } },
    { type: 'usage', usage: { inputTokens: 128, outputTokens: 8 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ],
}]

it.skipIf(MODE === 'record')('previews and inserts a skill from an answer without sending until the user confirms', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-skill-reply-'))
  onTestFinished(() => rm(temp, { recursive: true, force: true }))
  const replayOverride = join(temp, 'replay.override.json')
  await writeFile(replayOverride, JSON.stringify(FOLLOW_UP))
  const scaffold = await launchWebScaffold({ replayFixture: join(temp, 'override-only.jsonl'), replayOverride })
  onTestFinished(() => scaffold.close())
  for (const [name, description, policy] of [
    ['review-patch', 'Review the current patch for regressions.', ''],
    ['manual-review', 'Review the patch on request. Check compatibility, test coverage, and migration steps. Identify the affected files and explain what the reviewer can verify locally before merging the change.', 'disable-model-invocation: true'],
  ] as const) {
    const directory = join(scaffold.workspaceCwd, '.agents', 'skills', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), [
      '---', `name: ${name}`, `description: ${description}`, policy, '---', '', 'Inspect each changed line.', '',
    ].join('\n'))
  }
  const sessionId = await seedSession(scaffold, await readFile(join(DIR, 'session.v4.jsonl'), 'utf8'), 'assistant-skill-mentions')
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  const tripwire = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'assistant-skill-mentions'))
  await page.goto(scaffold.authenticatedUrl)
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const group = page.getByRole('treeitem', { name: /Ungrouped/ })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await page.locator('[data-row-key="session:assistant-skill-mentions"]').click()
  const skill = page.getByRole('button', { name: '/review-patch', exact: true })
  await skill.waitFor({ timeout: 15_000 })
  // The viewport reads direct flow children when paging or compensating for folded steps.
  expect(await page.locator('[data-chat-flow] > [data-slot="conversation.chat.flow"]').count()).toBe(1)
  const reply = page.locator('p').filter({ has: skill })
  await compareOrRefreshGolden(join(DIR, 'reply.expected.md'), await reply.ariaSnapshot(), MODE)
  const input = page.locator('[data-composer-input]').first()
  await writeComposerDraft(page, input, 'Check this')
  await skill.click()
  const menu = page.getByRole('menu')
  await menu.getByText('Review the current patch for regressions.').waitFor()
  await compareOrRefreshGolden(join(DIR, 'skill.expected.md'), await menu.ariaSnapshot(), MODE)
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  expect(await skill.evaluate(element => element === document.activeElement)).toBe(true)
  await page.keyboard.press('Enter')
  await menu.getByRole('menuitem', { name: 'View skill file' }).click()
  await page.locator('[data-document-markdown]').getByText('Inspect each changed line.').waitFor()
  expect(await input.textContent()).toBe('Check this')
  await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).click()
  await page.locator('[data-document-markdown]').waitFor({ state: 'hidden' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 390, height: 620 })
  await page.getByRole('button', { name: '/manual-review', exact: true }).click()
  await menu.getByText('/manual-review · user-only').waitFor()
  const bounds = await menu.boundingBox()
  expect(bounds!.x).toBeGreaterThan(0)
  expect(bounds!.x + bounds!.width).toBeLessThan(390)
  expect(bounds!.y).toBeGreaterThan(0)
  expect(bounds!.y + bounds!.height).toBeLessThan(620)
  expect(await menu.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await input.click()
  await menu.waitFor({ state: 'hidden' })
  await page.keyboard.press('End')
  await skill.click()
  const insert = menu.getByRole('menuitem', { name: 'Add to message' })
  await insert.click()
  await expect.poll(() => input.textContent()).toBe('Check this /review-patch ')
  expect(await input.evaluate(element => element === document.activeElement)).toBe(true)
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => input.textContent()).toBe('Check this')
  await skill.click()
  await insert.click()
  await page.keyboard.type('please')
  await expect.poll(() => input.textContent()).toBe('Check this /review-patch please')
  const settled = scaffold.whenTurnSettled()
  await page.keyboard.press('Enter')
  expect(await settled).toBe(sessionId)
  await page.getByText('Review complete.', { exact: true }).waitFor()
  const events = scaffold.ctx.agents.get(sessionId)!.session.snapshotEvents()
  const loads = events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'skill-invocation'
    ? [event.data] : [])
  expect(loads).toMatchObject([{ source: { name: 'review-patch' } }])
  const instructions = loads[0]!.content[0]
  expect(instructions?.type === 'text' ? instructions.text : undefined).toContain('Inspect each changed line.')
  expect(events.filter(event => event.type === 'turn/start')).toHaveLength(2)
  expect(tripwire.pageErrors).toEqual([])
  expect(tripwire.warnings).toEqual([])
  await assertFixtureInventory(DIR, ['session.v4.jsonl', 'reply.expected.md', 'skill.expected.md'])
}, 120_000)
