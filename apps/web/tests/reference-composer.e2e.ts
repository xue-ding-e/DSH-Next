// Web e2e scenario: the shipped composition discovers local files and cold
// sessions through the real Host, groups both domains in the shared @ menu,
// and projects each pick as a complete inline range without issuing a model call.
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { abbreviateHomePath } from '@deepseek-ai/dsh-util-workspace-path'
import {
  SESSION_FORMAT_VERSION,
  type SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { openSyntheticSession } from './synthetic-session.ts'
import type {} from '@deepseek-ai/dsh-session-reference/types'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  launchWebScaffold,
  seedSession,
  readPersistedEvents,
  watchConsole,
  acknowledgeReloadConnectionLoss,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, pinBrowserClock, revealNavigationDrawer, saveFailureShot, WEB_FIXTURE_TIME, writeComposerDraft } from './support.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/reference-composer', import.meta.url))
const MENU_EXPECTED = join(SNAPSHOT_DIR, 'menu.expected.md')
const ORDER_EXPECTED = join(SNAPSHOT_DIR, 'order.expected.md')
const MODE = webSnapshotMode()
const SOURCE_SESSION_ID = 'reference-source-session'
const TARGET_SESSION_ID = 'reference-order-target-session'

async function settledSourceOption(menu: Locator): Promise<Locator> {
  await expect.poll(
    () => menu.getByRole('option', { name: new RegExp(TARGET_SESSION_ID) }).count(),
    { timeout: 15_000 },
  ).toBe(0)
  const source = menu.getByRole('option', { name: new RegExp(SOURCE_SESSION_ID) })
  await expect.poll(() => source.count(), { timeout: 15_000 }).toBe(1)
  return source
}

async function settledFileOption(menu: Locator, name: string): Promise<Locator> {
  await expect.poll(() => menu.getByRole('option').count()).toBe(1)
  const option = menu.getByRole('option').filter({ has: menu.page().getByText(name, { exact: true }) })
  await option.waitFor()
  return option
}

/** Copy the composer's selection through a page-local clipboard, which parallel browser workers cannot disturb. */
function copiedText(input: Locator): Promise<string> {
  return input.evaluate((node) => {
    const clipboardData = new DataTransfer()
    node.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }))
    return clipboardData.getData('text/plain')
  })
}

// Clear retained suggestions and insert one complete query so an intermediate
// prefix cannot satisfy the caller's wait for a ready result row.
async function replaceReferenceQuery(page: Page, input: Locator, text: string): Promise<void> {
  await writeComposerDraft(page, input, '')
  await page.getByRole('listbox', { name: 'Trigger suggestions' }).waitFor({ state: 'hidden' })
  await input.click()
  await page.keyboard.insertText(text)
}

/** Build one closed source session with a stable title for reference discovery. */
async function sourceSessionFixture(): Promise<string> {
  await using fixture = await openSyntheticSession(SOURCE_SESSION_ID)
  const { session } = fixture
  session.append('turn/start', {
    turn: 1,
  })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Research context for the reference menu.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Research notes',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

/** Build one target log with the direct message durably before its recalled context. */
async function targetSessionFixture(): Promise<string> {
  await using fixture = await openSyntheticSession(TARGET_SESSION_ID)
  const { session } = fixture
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '@Research notes what changed?' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '## Referenced sessions\n\n<referenced-sessions>snapshot</referenced-sessions>' }],
    source: {
      kind: 'session-reference',
      form: 'recall',
      version: 1,
      references: [{
        sessionId: SOURCE_SESSION_ID,
        label: 'Research notes',
        capturedThroughSeq: SessionSeq(4),
        compacted: false,
        originalMessages: 2,
        retainedMessages: 2,
        omittedMessages: 0,
        omittedBytes: 0,
        truncated: false,
        inputIndex: 0,
      }],
    },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Reference order target',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

describe.skipIf(MODE === 'record')('web e2e: file and session references through the real host', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const targetCreatedAt = WEB_FIXTURE_TIME - 60_000
    await seedSession(scaffold, await sourceSessionFixture(), SOURCE_SESSION_ID, undefined, { createdAt: targetCreatedAt - 1 })
    await seedSession(scaffold, await targetSessionFixture(), TARGET_SESSION_ID, undefined, { createdAt: targetCreatedAt })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await pinBrowserClock(page)
    tripwire = watchConsole(page)
    // Fixture files land before the workspace connects so the Host's file
    // index never races their creation (the connect helper mkdirs the same
    // directory and tolerates it existing).
    await mkdir(join(scaffold.workspaceCwd, 'workspace'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'reference.txt'), 'reference fixture\n')
    await mkdir(join(scaffold.workspaceCwd, 'workspace', 'folderx'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'child.txt'), 'child fixture\n')
    // Two levels down: the breadcrumb needs a step above the current one to
    // return to, and a bare '@' lists only the top level, so the deeper tree
    // stays out of the menu golden.
    await mkdir(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested'), { recursive: true })
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested', 'leaf.txt'), 'leaf fixture\n')
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested', 'space name.txt'), 'space fixture\n')
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  async function verifyFileTreeDrop(page: Page) {
    const row = page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`)
    const ungrouped = page.getByRole('treeitem', { name: /Ungrouped/ })
    if (await ungrouped.getAttribute('aria-expanded') !== 'true') await ungrouped.click()
    await row.click()
    const input = page.locator('[data-composer-input]').first()
    const id = brandString<SessionId>(TARGET_SESSION_ID)
    const before = await readPersistedEvents(scaffold, id)
    const messages = before.filter(event => event.type === 'user/message' || event.type === 'turn/start')
    await writeComposerDraft(page, input, 'Keep the file reference draft. ')
    await page.getByRole('button', { name: 'Open right sidebar', exact: true }).click()
    await page.locator('[data-sidebar-right-guide-entry="files"]').click()
    const tree = page.locator('[data-files-state="tree"]')
    await tree.waitFor()
    const workspace = tree.locator('[data-files-entry="directory"]').getByRole('button', { name: 'workspace', exact: true })
    await workspace.waitFor()
    if (await workspace.getAttribute('aria-expanded') !== 'true') await workspace.click()
    const file = tree.locator('[data-files-entry="file"]').getByRole('button', { name: 'reference.txt', exact: true })
    const folder = tree.locator('[data-files-entry="directory"]').getByRole('button', { name: 'folderx', exact: true })
    const destination = page.locator('[data-conversation-content]').first()
    for (const source of [file, folder, file]) {
      await source.scrollIntoViewIfNeeded()
      const from = await source.boundingBox()
      const to = await destination.boundingBox()
      if (from === null || to === null) throw new Error('The file-tree drag surfaces must be visible')
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 3, { steps: 16 })
      const invitation = page.locator('[data-session-reference-drop]')
      await invitation.waitFor()
      expect(await invitation.textContent()).toBe('Release to reference a file or folder')
      await page.mouse.up()
      await invitation.waitFor({ state: 'hidden' })
      const name = source === folder ? 'folderx/' : 'reference.txt'
      await expect.poll(async () => {
        const chips = await input.locator('[data-composer-chip]').allTextContents()
        return {
          inserted: chips.includes(name),
          notice: await page.getByText('Could not add this path reference. Your draft was kept.', { exact: true }).count(),
        }
      }).toEqual({ inserted: true, notice: 0 })
    }
    expect(await input.locator('[data-composer-chip]').count()).toBe(2)
    expect(await input.textContent()).toContain('Keep the file reference draft.')
    const agent = scaffold.ctx.agents.get(id)
    expect(agent?.status).toBe('idle')
    expect(agent?.inbox.nextTurn).toEqual([])
    expect(agent?.inbox.nextStep).toEqual([])
    expect((await readPersistedEvents(scaffold, id)).filter(event => event.type === 'user/message' || event.type === 'turn/start'))
      .toEqual(messages)
    await writeComposerDraft(page, input, '')
  }

  it('groups both sources and projects files and sessions as structured inline icon labels', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-composer'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@')
    await expect.poll(() => menu.getByRole('option').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    // Session rows are dated from the live Host list, so their age bucket
    // advances while the suite runs.
    const snapshot = await captureStableAria(
      page, '[role="listbox"]', scaffold.workspaceCwd, {
        normalizeAge: true,
        replacements: [
          [abbreviateHomePath(scaffold.workspaceCwd, homedir()), '{{cwd}}'],
          [scaffold.workspaceCwd.replaceAll('\\', '\\\\'), '{{cwd}}'],
        ],
      },
    )
    await compareOrRefreshGolden(MENU_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Files & folders')
    expect(snapshot).toContain('Sessions')
    expect(snapshot).not.toContain('text: reference Files & folders')
    expect(snapshot).toContain('reference.txt')
    // A seed reaches disk as a log alone, and the Host labels a session from
    // its projections: no checkpoint, so the row is its id. The fixture's own
    // title (`Research notes`) is unreachable here by construction, and the
    // package suite owns the titled paths.
    expect(snapshot).toContain(SOURCE_SESSION_ID)
    expect(snapshot).not.toContain('Research notes')
    expect(snapshot).not.toContain('text: Subagents')

    await writeComposerDraft(page, input, '@reference')
    // The open menu keeps the previous query's rows while the new one loads
    // (stale-while-revalidate), and rows are keyed by index, so a click
    // resolved against a stale row lands on whatever settles into that slot.
    // `folderx/` matches only the bare '@' query: its disappearance marks the
    // settled result set.
    await expect.poll(() => menu.getByRole('option', { name: /folderx/ }).count(), { timeout: 15_000 }).toBe(0)
    await menu.getByRole('option', { name: /reference\.txt/ }).click()
    // The pick lands an atomic chip: a real DOM capsule carrying the domain
    // icon and the label (the canonical reference text lives on the node and
    // expands on submit; the surface text is the label plus the separator).
    const fileReference = page.locator('[data-composer-chip]').last()
    await expect.poll(() => fileReference.textContent()).toBe('reference.txt')
    await expect.poll(() => fileReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe('reference.txt ')
    // The serialized pick names the file by absolute path, so the sent text names it after the Session's directory moves.
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`@${join(scaffold.workspaceCwd, 'workspace', 'reference.txt')} `)

    await writeComposerDraft(page, input, '@reference-source')
    await (await settledSourceOption(menu)).click()
    const sessionReference = page.locator('[data-composer-chip]').last()
    await expect.poll(() => sessionReference.textContent()).toBe(SOURCE_SESSION_ID)
    await expect.poll(() => sessionReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe(`${SOURCE_SESSION_ID} `)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('typing a trigger directly ahead of a chip inserts without disturbing it', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-type-ahead'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@reference.txt')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await (await settledFileOption(menu, 'reference.txt')).click()
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // The #2813 gesture: collapse the caret to the document start, directly
    // ahead of the chip, and open the trigger menu there.
    await input.click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('@reference-source')
    await (await settledSourceOption(menu)).click()

    // Both chips survive the boundary insert: the session chip lands ahead of
    // the intact file chip.
    const chips = input.locator('[data-composer-chip]')
    await expect.poll(() => chips.count()).toBe(2)
    await expect.poll(() => chips.first().textContent()).toBe(SOURCE_SESSION_ID)
    await expect.poll(() => chips.last().textContent()).toBe('reference.txt')
    await expect.poll(() => input.textContent()).toBe(`${SOURCE_SESSION_ID} reference.txt `)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('arrows step across a chip in one move and Backspace removes it whole', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-keyboard'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await writeComposerDraft(page, input, '@reference.txt')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await (await settledFileOption(menu, 'reference.txt')).click()
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // First ArrowLeft crosses the trailing space; the second steps across the
    // chip in one move — no keyboard-selected intermediate state — and typing
    // continues normally on the far side.
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('pre')
    await expect.poll(() => input.textContent()).toBe('prereference.txt ')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // A collapsed Backspace directly ahead of the chip removes the typed
    // character only; the chip's identity is untouched (#2814's gesture).
    await page.keyboard.press('Backspace')
    await expect.poll(() => input.textContent()).toBe('prreference.txt ')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(1)

    // ArrowRight steps back across the chip; Backspace directly behind it
    // removes the whole chip in one keystroke.
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Backspace')
    await expect.poll(() => input.locator('[data-composer-chip]').count()).toBe(0)
    await expect.poll(() => input.textContent()).toBe('pr ')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('keeps a file path typed by hand in typed order', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-typed-path'))
    const input = page.locator('[data-composer-input]').first()

    // No menu pick: every character of the path arrives as its own key press.
    await writeComposerDraft(page, input, '@folderx/nested/leaf.txt')
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/leaf.txt')
    // The caret follows the last character, and the sentence's period stays outside the reference.
    await page.keyboard.type('. Done')
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/leaf.txt. Done')
    await expect.poll(() => input.locator('[data-composer-text-ref]').allTextContents())
      .toEqual(['@folderx/nested/leaf.txt'])

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('settles a folder as an atomic chip; Tab and the chevron drill instead', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-folder'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    // Settle: Enter on the highlighted folder row resolves the folder itself
    // as an atomic chip — folder glyph, no trigger character, one unit.
    await replaceReferenceQuery(page, input, '@folderx')
    // First folder query on this page: allow the Host index a cold start.
    await menu.getByRole('option', { name: /^folderx\// }).waitFor({ timeout: 60_000 })
    await page.keyboard.press('Enter')
    const chip = input.locator('[data-composer-chip]').last()
    await expect.poll(() => chip.textContent()).toBe('folderx/')
    await expect.poll(() => chip.locator('svg').count()).toBe(1)
    await expect.poll(() => input.textContent()).toBe('folderx/ ')

    // Tab drills: the literal descent text stays editable and the open menu
    // lists the folder's children.
    await replaceReferenceQuery(page, input, '@folderx')
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Tab')
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()

    // The row chevron drills the same way by pointer, header included: a
    // pointer descent reaches the same listing a Tab descent does.
    await replaceReferenceQuery(page, input, '@folderx')
    const row = menu.getByRole('option', { name: /^folderx\// })
    await row.waitFor()
    await row.getByRole('button', { name: 'Browse folder' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()
    await expect.poll(() => page.getByRole('navigation', { name: 'Folder navigation' })
      .getByRole('button').allTextContents()).toEqual(['Workspace', 'folderx'])
    // The listing knows it was drilled into, so its rows drop the location the
    // header already carries.
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).textContent())
      .toBe('child.txt')
    await page.keyboard.press('Escape')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('a drilled listing carries a breadcrumb back to the workspace root', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-breadcrumb'))
    const input = page.locator('[data-composer-input]').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const crumbs = page.getByRole('navigation', { name: 'Folder navigation' })

    // A path the user typed carries its own context: no header.
    await replaceReferenceQuery(page, input, '@folderx/')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor({ timeout: 60_000 })
    await expect.poll(() => crumbs.count()).toBe(0)

    // The same listing reached by drilling owes the user the way back.
    await replaceReferenceQuery(page, input, '@folderx')
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Tab')
    await menu.getByRole('option', { name: /child\.txt/ }).waitFor()
    await crumbs.waitFor()
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx'])
    // The listed folder is where the menu already is: its crumb is inert, and
    // the rows drop the location the header now carries.
    await expect.poll(() => crumbs.getByRole('button', { name: 'folderx' }).isDisabled()).toBe(true)
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).textContent())
      .toBe('child.txt')

    // A crumb above the current step re-lists that directory and keeps the
    // header, which now names the step it returned to.
    await replaceReferenceQuery(page, input, '@folderx/nested')
    await expect.poll(() => menu.getByRole('option', { name: /child\.txt/ }).count()).toBe(0)
    const nested = menu.getByRole('option', { name: /^nested\// })
    await nested.waitFor()
    await nested.getByRole('button', { name: 'Browse folder' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/nested/')
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx', 'nested'])
    await crumbs.getByRole('button', { name: 'folderx' }).click()
    await expect.poll(() => input.textContent()).toBe('@folderx/')
    await expect.poll(() => crumbs.getByRole('button').allTextContents())
      .toEqual(['Workspace', 'folderx'])

    // Clicking the root crumb rewrites the token back to a bare trigger.
    await crumbs.getByRole('button', { name: 'Workspace' }).click()
    await expect.poll(() => input.textContent()).toBe('@')
    await expect.poll(() => crumbs.count()).toBe(0)
    await menu.getByRole('option', { name: /^folderx\// }).waitFor()
    await page.keyboard.press('Escape')

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('renders the direct message followed by its logged recall as a collapsed Context row', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-order'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    // Both logs were written behind the running Host and have no cache rows, so
    // cold listing uses their shared Workspace fallback. Explicit creation
    // times keep the target first without opening either body for a title.
    const groupSection = group.locator('xpath=ancestor::*[contains(@class, "groupSection")][1]')
    const target = groupSection.locator('[role="treeitem"]').nth(1)
    await target.waitFor({ timeout: 15_000 })
    await target.click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor({ timeout: 15_000 })
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), '')
    const events = await readPersistedEvents(scaffold, brandString<SessionId>(TARGET_SESSION_ID))
    const inputs = events.filter(event => event.type === 'user/message')
    expect(inputs.map(event => event.data.source.kind)).toEqual(['user', 'session-reference'])
    expect(inputs[0]?.seq).toBeLessThan(inputs[1]!.seq)
    expect(JSON.stringify(inputs[1]?.data)).toContain('<referenced-sessions>snapshot</referenced-sessions>')
    const recall = page.locator('[data-chat-flow-kind="context"]')
    expect(await recall.count()).toBe(1)
    expect(await recall.locator('[data-context-recall-icon]').count()).toBe(1)
    expect(await recall.locator('[aria-expanded]').getAttribute('aria-expanded')).toBe('false')
    // The recall follows the direct message, matching their logged order.
    expect(await page.locator('[data-chat-flow-kind="user"], [data-chat-flow-kind="context"]')
      .evaluateAll(rows => rows.map(row => row.getAttribute('data-chat-flow-kind')))).toEqual(['user', 'context'])

    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(TARGET_SESSION_ID).join('{{targetId}}')
    await compareOrRefreshGolden(ORDER_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('- link "Research notes"\n- text: what changed?')
    expect(snapshot).not.toContain('Session recall Research notes')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['menu.expected.md', 'order.expected.md'])
  })

  it('drags file-tree files and folders onto the conversation without sending or uploading', async () => {
    const isolated = await newEnglishPage(browser)
    try {
      await isolated.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await verifyFileTreeDrop(isolated)
    } finally {
      await isolated.context().close()
    }
  })

  it('adds a sidebar file after retained selection without sending and undoes it as one edit', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-add-to-chat'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor()
    const input = page.locator('[data-composer-input]').first()
    const suggestions = page.getByRole('listbox', { name: 'Trigger suggestions' })
    const directory = join(scaffold.workspaceCwd, 'workspace', 'folderx', 'nested')
    const file = join(directory, 'space name.txt')
    const sessionId = brandString<SessionId>(TARGET_SESSION_ID)
    const beforeEvents = (await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))
    const beforeMessages = await page.locator('[data-chat-flow-kind="user"]').count()

    // An absolute query compares the same resource spelling as the sidebar.
    await replaceReferenceQuery(page, input, `@"${directory}/`)
    const option = suggestions.getByRole('option', { name: /^space name\.txt/ })
    await option.waitFor({ timeout: 15_000 })
    await option.click()
    const chip = input.locator('[data-composer-chip]')
    await expect.poll(() => chip.textContent()).toBe('space name.txt')
    const pickerAppearance = await chip.evaluate(node => ({
      source: node.getAttribute('data-composer-chip'),
      label: node.textContent,
      icons: node.querySelectorAll('svg').length,
    }))
    await page.keyboard.press('ControlOrMeta+A')
    const pickerClipboard = await copiedText(input)
    expect(pickerClipboard).toBe(`@"${file.split(sep).join('/')}" `)
    await writeComposerDraft(page, input, '')

    const column = page.locator('[data-rightbar-col]')
    await page.locator('[data-sidebar-right-expand]').click()
    await column.locator('[data-sidebar-right-guide-entry="files"]').click()
    const navigator = column.locator('[data-files-navigator]:visible')
    await navigator.waitFor()
    for (const name of ['workspace', 'folderx', 'nested']) {
      const folder = navigator.getByRole('button', { name, exact: true })
      await folder.waitFor()
      if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click()
    }
    const row = navigator.getByRole('button', { name: 'space name.txt', exact: true })
    await row.waitFor()
    const draft = 'Review selected, then finish.'
    await writeComposerDraft(page, input, draft)
    const word = await input.evaluate((node) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()
      if (text === null) throw new Error('Composer draft has no text')
      const range = document.createRange()
      range.setStart(text, 'Review '.length)
      range.setEnd(text, 'Review selected'.length)
      const rect = range.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await page.mouse.dblclick(word.x, word.y)
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('selected')
    // Copy observes the editor's committed selection, not only the native range.
    await expect.poll(() => copiedText(input)).toBe('selected')

    await row.click({ button: 'right' })
    const menu = page.getByRole('menu')
    const action = menu.getByRole('menuitem', { name: 'Add to chat', exact: true })
    await action.waitFor()
    expect(await menu.getByRole('menuitem').last().textContent()).toBe('Add to chat')
    expect(await action.isEnabled()).toBe(true)
    await action.click()
    await menu.waitFor({ state: 'hidden' })
    await expect.poll(() => input.evaluate(node => node === document.activeElement)).toBe(true)
    await expect.poll(() => input.textContent()).toBe('Review selected space name.txt , then finish.')
    expect(await chip.evaluate(node => ({
      source: node.getAttribute('data-composer-chip'),
      label: node.textContent,
      icons: node.querySelectorAll('svg').length,
    }))).toEqual(pickerAppearance)
    await page.keyboard.press('ControlOrMeta+A')
    const menuClipboard = await copiedText(input)
    // The file tree keeps the native Workspace prefix. Compare the complete draft using the same absolute filename.
    expect(menuClipboard.split(sep).join('/')).toBe(`Review selected ${pickerClipboard}, then finish.`)

    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(() => input.textContent()).toBe(draft)
    expect(await chip.count()).toBe(0)
    expect(await input.evaluate(node => node === document.activeElement)).toBe(true)
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(beforeMessages)
    expect((await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))).toEqual(beforeEvents)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
  it('references a Session row dropped on the composer after the retained selection and undoes it as one edit', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-session-drop'))
    const group = page.getByRole('treeitem', { name: /Ungrouped/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor()
    const input = page.locator('[data-composer-input]').first()
    const chip = input.locator('[data-composer-chip]')
    const sessionId = brandString<SessionId>(TARGET_SESSION_ID)
    // Opening a Session records its own settings events; a sent draft would add a message or a turn.
    const conversationEvents = async () => (await readPersistedEvents(scaffold, sessionId))
      .filter(event => event.type === 'user/message' || event.type.startsWith('turn/'))
    const beforeEvents = await conversationEvents()
    const rowOrder = () => page.locator('[data-row-key^="session:"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-row-key')))
    const beforeOrder = await rowOrder()

    // Opening the source populates its title cache, so the title-dependent navigation scenario runs after this drop.
    await replaceReferenceQuery(page, input, '@reference-source')
    await (await settledSourceOption(page.getByRole('listbox', { name: 'Trigger suggestions' }))).click()
    await expect.poll(() => chip.textContent()).toBe(SOURCE_SESSION_ID)
    await page.keyboard.press('ControlOrMeta+A')
    const pickerClipboard = await copiedText(input)
    expect(pickerClipboard).toMatch(/^@\[reference-source-session\]\(dsh-session:[\w-]+\) $/)

    // The dedicated sidebar card stays outside the composer's reference target.
    const collapse = page.getByRole('button', { name: 'Collapse right sidebar' })
    if (await collapse.count() > 0) await collapse.click()
    await page.locator('[data-sidebar-right-expand]').waitFor()
    const draft = 'Compare selected, then finish.'
    await writeComposerDraft(page, input, draft)
    const word = await input.evaluate((node) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode()
      if (text === null) throw new Error('Composer draft has no text')
      const range = document.createRange()
      range.setStart(text, 'Compare '.length)
      range.setEnd(text, 'Compare selected'.length)
      const rect = range.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await page.mouse.dblclick(word.x, word.y)
    // Copy observes the editor's committed selection, which the drop inserts after.
    await expect.poll(() => copiedText(input)).toBe('selected')

    const row = (await page.locator(`[data-row-key="session:${SOURCE_SESSION_ID}"]`).boundingBox())!
    const composer = (await page.locator('[data-composer-card]').filter({ has: input }).boundingBox())!
    const x = composer.x + composer.width / 2
    const y = composer.y + composer.height / 2
    await page.mouse.move(row.x + 30, row.y + row.height / 2)
    await page.mouse.down()
    await page.mouse.move(row.x + 40, row.y + row.height / 2 + 10, { steps: 3 })
    const invitation = page.locator('[data-session-reference-drop]')
    const sidebarTarget = page.locator('[data-drop-zone][data-compact]').filter({ hasText: 'Open in sidebar' })
    await sidebarTarget.waitFor()
    expect(await page.locator('[data-drop-zone]').count()).toBe(1)
    expect(await invitation.count()).toBe(0)
    const sidebarBounds = await sidebarTarget.boundingBox()
    if (sidebarBounds === null) throw new Error('The sidebar card has no hit area')
    expect(sidebarBounds.x).toBeGreaterThan(x)
    // Keep the native pointer over the retained selection while Chromium delivers the first dragover.
    await expect.poll(async () => {
      await page.mouse.move(x + 1, y)
      await page.mouse.move(x, y)
      return invitation.isVisible()
    }, { timeout: 15_000 }).toBe(true)
    expect(await invitation.textContent()).toBe('Release to reference chat')
    expect(await page.locator('[data-drop-zone]').count()).toBe(1)
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-drop-zone]') === null,
      { x, y })).toBe(true)
    await page.mouse.up()
    await invitation.waitFor({ state: 'hidden' })

    // The selected word stays, and the reference follows it.
    await expect.poll(() => input.textContent()).toBe(`Compare selected ${SOURCE_SESSION_ID} , then finish.`)
    // The targets leave when the drag ends, after the drop itself.
    await expect.poll(() => page.locator('[data-drop-zone]').count()).toBe(0)
    expect(await chip.evaluate(node => ({ label: node.textContent, icons: node.querySelectorAll('svg').length })))
      .toEqual({ label: SOURCE_SESSION_ID, icons: 1 })
    // The keyboard is back in the draft with the caret after the reference.
    await expect.poll(() => input.evaluate(node => node === document.activeElement)).toBe(true)
    // One insertion is one undo step, however slowly the keys would have arrived.
    await page.keyboard.insertText('too')
    await expect.poll(() => input.textContent()).toBe(`Compare selected ${SOURCE_SESSION_ID} too, then finish.`)
    await page.keyboard.press('ControlOrMeta+A')
    expect(await copiedText(input)).toBe(`Compare selected ${pickerClipboard}too, then finish.`)

    await page.keyboard.press('ControlOrMeta+Z')
    await page.keyboard.press('ControlOrMeta+Z')
    await expect.poll(() => input.textContent()).toBe(draft)
    expect(await chip.count()).toBe(0)
    // The drop neither reordered the list, opened the Session aside, nor sent anything.
    expect(await rowOrder()).toEqual(beforeOrder)
    expect(await page.locator('[data-sidebar-chat]').count()).toBe(0)
    expect(await conversationEvents()).toEqual(beforeEvents)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('keeps recent conversations in update order across navigation and reload without changing the workspace tree', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-recent-order'))
    const recent = page.getByRole('region', { name: 'Recent', exact: true })
    const rows = recent.locator('[data-row-key^="recent-session:"]')
    const treeRows = page.locator('[role="treeitem"][data-row-key^="session:"]')
    const treeOrder = await treeRows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))
    expect(treeOrder).toEqual(expect.arrayContaining([`session:${SOURCE_SESSION_ID}`, `session:${TARGET_SESSION_ID}`]))
    const recentOrder = await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))
    const openedAt = Date.now() + 60_000
    await page.clock.setFixedTime(openedAt)
    await recent.locator(`[data-row-key="recent-session:${SOURCE_SESSION_ID}"]`).click()
    await expect.poll(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))).toEqual(recentOrder)
    await page.clock.setFixedTime(openedAt + 1_000)
    await recent.locator(`[data-row-key="recent-session:${TARGET_SESSION_ID}"]`).click()
    await expect.poll(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))).toEqual(recentOrder)
    expect(await treeRows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))).toEqual(treeOrder)

    const warningStart = tripwire.warnings.length
    await page.reload()
    await recent.waitFor()
    await expect.poll(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))).toEqual(recentOrder)
    await expect.poll(() => treeRows.evaluateAll(elements => elements.map(element => element.getAttribute('data-row-key')))).toEqual(treeOrder)
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})

describe.skipIf(MODE === 'record')('web e2e: native conversation drag surfaces', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const source = await seedSession(scaffold, await sourceSessionFixture(), SOURCE_SESSION_ID)
    await seedSession(scaffold, await targetSessionFixture(), TARGET_SESSION_ID)
    await scaffold.ctx.sessionController.rename({ sessionId: source, title: 'Research notes' })
    browser = await chromium.launch()
  }, 120_000)

  beforeEach(async () => {
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  })

  afterEach(async () => {
    await page?.context().close()
  })

  afterAll(async () => {
    try { await browser?.close() }
    finally { await scaffold?.close() }
  })

  it.each([
    ['recent', 'content', 1680], ['workspace', 'content', 1680],
    ['recent', 'rightbar', 1680], ['workspace', 'rightbar', 1680], ['search', 'content', 1680],
  ] as const)('drags a %s conversation onto %s at %ipx without losing its draft or reordering the sidebar', async (origin, destinationArea, width) => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-drag'))
    await page.setViewportSize({ width, height: 1000 })
    await page.emulateMedia({ colorScheme: origin === 'workspace' ? 'dark' : 'light' })
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, 'Keep this draft. ')
    if (origin === 'workspace') {
      const group = page.getByRole('treeitem', { name: /Ungrouped/ })
      if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    }
    const search = page.getByRole('textbox', { name: 'Search sessions', exact: true })
    if (origin === 'search') {
      await page.getByRole('button', { name: 'Search sessions', exact: true }).click()
      await search.fill('Research notes')
    }
    const rowKind = origin === 'recent' ? 'recent-session' : 'session'
    const source = origin === 'search'
      ? page.getByRole('tree', { name: 'Search results', exact: true }).getByRole('treeitem', { name: /^Research notes/ })
      : page.locator(`[data-row-key="${rowKind}:${SOURCE_SESSION_ID}"]`)
    await source.waitFor()
    await expect.poll(() => source.textContent()).toContain('Research notes')
    if (destinationArea === 'rightbar') await page.getByRole('button', { name: 'Open right sidebar', exact: true }).click()
    const destinationRegion = page.locator(destinationArea === 'rightbar' ? '[data-rightbar-col]' : '[data-conversation-content]').first()
    await expect.poll(async () => (await destinationRegion.boundingBox())?.width ?? 0).toBeGreaterThan(0)
    await source.hover()
    const order = await page.evaluate(() => localStorage.getItem('dsh.workspace.view.v5'))
    const from = await source.boundingBox()
    const destination = await destinationRegion.boundingBox()
    if (from === null || destination === null) throw new Error('Conversation drag targets are not visible')
    await page.mouse.move(from.x + 30, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + 40, from.y + from.height / 2 + 10, { steps: 3 })
    if (origin === 'workspace') {
      const hovered = await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).boundingBox()
      if (hovered === null) throw new Error('Sidebar reorder row is not visible')
      await page.mouse.move(hovered.x + hovered.width / 2, hovered.y + hovered.height / 2, { steps: 10 })
    }
    await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 3, { steps: 10 })
    const invitation = page.locator('[data-session-reference-drop]')
    await invitation.waitFor({ state: 'visible', timeout: 10_000 })
    expect(await invitation.textContent()).toBe('Release to reference chat')
    const main = await page.locator('[data-main-column]').boundingBox()
    const mask = await invitation.boundingBox()
    if (main === null || mask === null) throw new Error('Drop invitation bounds are unavailable')
    expect(mask.x).toBeCloseTo(main.x, 0)
    expect(mask.width).toBeGreaterThanOrEqual(main.width)
    const hint = await invitation.locator('span').boundingBox()
    if (hint === null) throw new Error('Drop invitation text is unavailable')
    expect(hint.x).toBeGreaterThanOrEqual(mask.x)
    expect(hint.x + hint.width).toBeLessThanOrEqual(mask.x + mask.width)
    await page.mouse.move(from.x + 30, from.y + from.height / 2, { steps: 10 })
    await invitation.waitFor({ state: 'hidden' })
    await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 3, { steps: 10 })
    await invitation.waitFor({ state: 'visible' })
    await page.mouse.up()
    await invitation.waitFor({ state: 'hidden' })
    const chip = input.locator('[data-composer-chip]')
    await expect.poll(() => chip.count()).toBe(1)
    expect(await chip.textContent()).toBe('Research notes')
    expect(await input.textContent()).toContain('Keep this draft.')
    if (origin === 'search') {
      await page.mouse.move(from.x + 30, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 3, { steps: 10 })
      await invitation.waitFor({ state: 'visible' })
      await page.mouse.up()
      await invitation.waitFor({ state: 'hidden' })
      expect(await chip.count()).toBe(1)
    }
    await page.keyboard.insertText('Continue typing')
    expect(await input.textContent()).toContain('Continue typing')
    expect(await page.evaluate(() => localStorage.getItem('dsh.workspace.view.v5'))).toBe(order)
    await writeComposerDraft(page, input, '')
    if (destinationArea === 'rightbar') await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).click()
    expect(tripwire.warnings).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
  })

  it('opens a dragged conversation from the dedicated sidebar target', async () => {
    try {
      const group = page.getByRole('treeitem', { name: /Ungrouped/ })
      if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
      await page.locator(`[data-row-key="session:${TARGET_SESSION_ID}"]`).click()
      await page.locator(`[data-main-column] [data-conversation-session="${TARGET_SESSION_ID}"]`).waitFor()

      const source = page.locator(`[data-row-key="session:${SOURCE_SESSION_ID}"]`)
      await source.hover()
      const from = await source.boundingBox()
      if (from === null) throw new Error('Sidebar drag source is unavailable')
      const start = { x: from.x + 30, y: from.y + from.height / 2 }
      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.mouse.move(start.x + 10, start.y, { steps: 3 })
      const target = page.locator('[data-drop-zone]').filter({ hasText: 'Open in sidebar' })
      await target.waitFor()
      const to = await target.boundingBox()
      if (to === null) throw new Error('Sidebar drop target is unavailable')
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 })
      await page.mouse.up()

      await page.locator('[data-rightbar-col]').getByText('Research context for the reference menu.').waitFor()
      expect(await page.locator(`[data-main-column] [data-conversation-session="${TARGET_SESSION_ID}"]`).count()).toBe(1)
      expect(await page.locator('[data-main-column] [data-composer-chip]').count()).toBe(0)
    } finally {
      await page.mouse.up()
    }
  })

  it('keeps a native reference drop on the narrow navigation mask out of the inert conversation', async () => {
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, 'Keep this draft. ')
    await page.setViewportSize({ width: 390, height: 1000 })
    await revealNavigationDrawer(page, 'en')
    const drawer = page.getByRole('dialog', { name: 'Navigation', exact: true })
    const group = drawer.getByRole('treeitem', { name: /Ungrouped/ })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    const source = drawer.locator(`[data-row-key="session:${SOURCE_SESSION_ID}"]`)
    await source.hover()
    await page.evaluate(() => {
      document.addEventListener('dragover', (event) => {
        document.documentElement.dataset.nativeReferenceDrag = String(event.dataTransfer?.types.includes('application/x-dsh-session-reference'))
      }, { capture: true, once: true })
    })
    const row = await source.boundingBox()
    if (row === null) throw new Error('Narrow navigation drag source is not visible')
    await page.mouse.move(row.x + 30, row.y + row.height / 2)
    await page.mouse.down()
    await page.mouse.move(row.x + 40, row.y + row.height / 2, { steps: 3 })
    await expect.poll(() => page.locator('html').getAttribute('data-native-reference-drag')).toBe('true')
    await page.mouse.move(385, row.y + row.height / 2, { steps: 10 })
    expect(await page.locator('[data-session-reference-drop]').count()).toBe(0)
    await page.mouse.up()
    expect(await input.locator('[data-composer-chip]').count()).toBe(0)
    expect(await input.textContent()).toContain('Keep this draft.')
  })
})
