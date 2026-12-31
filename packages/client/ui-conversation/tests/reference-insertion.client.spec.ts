// @vitest-environment jsdom
/** Reference insertion from outside the composer follows Session, submission, and disposal state. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { $getRoot } from 'lexical'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComposerBlock } from '../src/client/contract/composer-blocks.ts'
import type { ReferenceInsert } from '../src/client/contract/draft-editor.ts'
import type { DraftAttachmentId, SubmitOutcome } from '../src/client/contract/input.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'

const reference: ReferenceInsert = {
  source: 'reference', ref: '@"/work/a b.md"', label: 'a b.md', appearance: 'file', clipboardText: '@"/work/a b.md"',
}

type SessionGate = Pick<SessionSnapshot, 'removed' | 'subagent'>

function bench() {
  const pending = Promise.withResolvers<SubmitOutcome>()
  const sink = vi.fn(() => pending.promise)
  const sources: { session: SessionGate; block: ComposerBlock | undefined } = {
    session: { removed: false, subagent: null }, block: undefined,
  }
  const shell = new SessionInputShell({
    actx: {} as Context,
    defaultSink: sink,
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
    session: () => sources.session,
    composerBlock: () => sources.block,
  })
  onTestFinished(() => { shell.dispose() })
  return { shell, sink, pending, sources }
}

const child = (mode: 'one-shot' | 'continuable'): SessionGate['subagent'] => ({
  address: { parentSessionId: 'parent' as SessionId, childSessionId: 'child' as SessionId, mode },
})

it('separates plain references from surrounding text and retains file chips without sending', () => {
  const { shell, sink } = bench()
  expect(shell.addTextReference('/review')).toBe(true)
  expect(shell.snapshot.draft).toBe('/review ')
  shell.setDraft('Check')
  expect(shell.addTextReference('/review')).toBe(true)
  expect(shell.snapshot.draft).toBe('Check /review ')
  expect(shell.addReferences([reference])).toBe(true)
  expect(shell.addTextReference('/explain')).toBe(true)
  expect(shell.snapshot.draft).toBe('Check /review @"/work/a b.md" /explain ')
  expect(shell.snapshot.occurrences).toHaveLength(1)
  expect(sink).not.toHaveBeenCalled()
})

it('keeps selected draft text and attachments and does not append to a claimed command', () => {
  const { shell } = bench()
  shell.setDraft('Check these changes')
  shell.addAttachments(['photo' as DraftAttachmentId])
  shell.editor.update(() => {
    $getRoot().getAllTextNodes()[0]!.select(6, 11)
  }, { discrete: true })
  expect(shell.addTextReference('/review')).toBe(true)
  expect(shell.snapshot.draft).toBe('Check these /review changes')
  expect(shell.snapshot.attachmentIds).toEqual(['photo'])
  shell.setDraft('/goal ')
  expect(shell.beginCommand({
    name: 'goal', token: '/goal ', attachments: true, submit: async () => ({ kind: 'success' }),
  }, { start: 0, end: 6, draftRev: shell.snapshot.draftRev })).toBe(true)
  expect(shell.addTextReference('/review')).toBe(false)
  expect(shell.snapshot.draft).toBe('/goal ')
})

it('separates a dropped Session from draft text and keeps one chip for repeated drops', () => {
  const { shell } = bench()
  const ref = '@[Research](dsh-session:InNvdXJjZSI)'
  const dragged = { source: 'reference', ref, label: 'Research', appearance: 'session', clipboardText: ref } as const
  shell.setDraft('Compare')
  expect(shell.insertReferenceAtCaret(dragged)).toBe(true)
  expect(shell.snapshot.draft).toBe(`Compare ${ref} `)
  expect(shell.insertReferenceAtCaret(dragged)).toBe(true)
  expect(shell.snapshot.occurrences).toHaveLength(1)
  expect(shell.snapshot.draft).toBe(`Compare ${ref} `)
})

it('inserts references without attachments and refuses while a submission owns the draft', async () => {
  const { shell, pending } = bench()
  expect(shell.canInsertReferences()).toBe(true)
  shell.setDraft('Review')
  expect(shell.addReferences([reference])).toBe(true)
  expect(shell.snapshot.draft).toBe('Review @"/work/a b.md" ')
  expect(shell.snapshot.attachmentIds).toEqual([])
  shell.submit()
  expect(shell.canInsertReferences()).toBe(false)
  expect(shell.addReferences([reference])).toBe(false)
  expect(shell.addTextReference('/review')).toBe(false)
  pending.resolve({ kind: 'success' })
  await vi.waitFor(() => { expect(shell.canInsertReferences()).toBe(true) })
})

it('reads Session removal, subagent mode, and composer blocks at each call', () => {
  const { shell, sources } = bench()
  sources.session = { removed: true, subagent: null }
  expect(shell.canInsertReferences()).toBe(false)
  expect(shell.addReferences([reference])).toBe(false)
  expect(shell.snapshot.draft).toBe('')
  sources.session = { removed: false, subagent: child('one-shot') }
  expect(shell.canInsertReferences()).toBe(false)
  sources.session = { removed: false, subagent: child('continuable') }
  expect(shell.canInsertReferences()).toBe(true)
  sources.block = { reason: 'Unavailable' }
  expect(shell.canInsertReferences()).toBe(false)
  expect(shell.addReferences([reference])).toBe(false)
  expect(shell.addTextReference('/review')).toBe(false)
  sources.block = undefined
  expect(shell.addReferences([reference])).toBe(true)
})

it('refuses after disposal and permits insertion without Session sources', () => {
  const { shell } = bench()
  shell.dispose()
  expect(shell.canInsertReferences()).toBe(false)
  expect(shell.addReferences([reference])).toBe(false)
  expect(shell.addTextReference('/review')).toBe(false)
  const bare = new SessionInputShell({
    actx: {} as Context,
    defaultSink: async () => ({ kind: 'success' }),
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: token => token },
  })
  onTestFinished(() => { bare.dispose() })
  expect(bare.canInsertReferences()).toBe(true)
  expect(bare.addReferences([reference])).toBe(true)
})
