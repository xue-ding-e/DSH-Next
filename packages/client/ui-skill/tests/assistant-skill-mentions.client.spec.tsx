// @vitest-environment jsdom
/** Skill mentions in assistant prose, independent of recorded user invocations and tool rows. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SkillEntry } from '@deepseek-ai/dsh-api-remotes/client'
import { makeTranslate, sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AssistantSkillMentions } from '../src/client/AssistantSkillMentions.tsx'
import { zh } from '../src/client/locales.ts'

type Props = Parameters<typeof AssistantSkillMentions>[0]
const review = { name: 'review', description: '检查修改', modelInvocable: true, path: '/skills/review/SKILL.md' }
const manual = { name: 'my-skill', description: '整理材料', modelInvocable: false, whenToUse: '提交之前' }
const labels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }
const t: Props['t'] = makeTranslate(zh, commonZh)

function props(catalog: readonly SkillEntry[] | undefined): Omit<Props, 'children'> {
  return {
    t,
    warmCatalog: vi.fn(),
    previewSkill: vi.fn(() => true),
    insertSkill: vi.fn(() => true),
    useSkillCatalog: select => select(catalog),
    useInput: select => select({ draft: '', draftRev: 1, phase: 'plain', attachmentIds: [], occurrences: [], queue: [] }),
    useSession: select => select(sessionSnapshot(SessionId('mentions'))),
    useAccess: () => true,
    useComposerBlock: select => select(undefined),
  }
}

afterEach(cleanup)

describe('AssistantSkillMentions', () => {
  it('recognizes exact names beside CJK punctuation and leaves paths, commands and links alone', () => {
    const text = [
      '使用/review，然后用 **/my-skill**。Try /review, or `$review`.',
      '/unknown /review-tool /review.md /review/subdir a/review C:/review ~/review /review:24 /review?x=1 /review#readme',
      '`run /review` [see /review](https://example.org) [`/review`](https://example.org)',
      '```shell\n/review\n```',
    ].join('\n\n')
    const open = vi.fn()
    const view = render(<MarkdownDelegateProvider openExternalLink={open}>
      <AssistantSkillMentions {...props([review, manual])}>
        <MarkdownText text={text} inlineMentions labels={labels} />
      </AssistantSkillMentions>
    </MarkdownDelegateProvider>)
    expect([...view.container.querySelectorAll('[data-ref-chip]')].map(node => node.textContent))
      .toEqual(['/review', '/my-skill', '/review', '$review'])
    expect(view.container.textContent).toContain('使用/review，然后用 /my-skill。Try /review, or $review.')
    fireEvent.click(screen.getByRole('link', { name: 'see /review' }))
    expect(open).toHaveBeenCalledWith('https://example.org')
  })

  it('keeps unconfirmed mentions inert and removes an open action when the catalog is invalidated', () => {
    const content = (catalog: readonly SkillEntry[] | undefined) => (
      <AssistantSkillMentions {...props(catalog)}>
        <MarkdownText inlineMentions streaming text={'`/review`'} labels={labels} />
      </AssistantSkillMentions>
    )
    const view = render(content(undefined))
    expect(screen.getByText('/review').tagName).toBe('CODE')
    view.rerender(content([review]))
    fireEvent.click(screen.getByRole('button', { name: '/review' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    view.rerender(content([]))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByText('/review').tagName).toBe('CODE')
  })

  it('shows guidance for a user-only skill without a file and inserts only on explicit selection', () => {
    const actions = props([manual])
    render(<AssistantSkillMentions {...actions}>
      <MarkdownText inlineMentions text="/my-skill" labels={labels} />
    </AssistantSkillMentions>)
    const trigger = screen.getByRole('button', { name: '/my-skill' })
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('/my-skill · 仅用户')).toBeTruthy()
    expect(screen.getByText('提交之前')).toBeTruthy()
    expect(screen.queryByText(zh['mention.preview'])).toBeNull()
    expect(actions.insertSkill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: zh['mention.insert'] }))
    expect(actions.insertSkill).toHaveBeenCalledWith(manual)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('disables editing independently of preview and surfaces a rejected activation', () => {
    const actions = props([review])
    const preview = vi.fn(() => false)
    render(<AssistantSkillMentions {...actions} previewSkill={preview} useComposerBlock={select => select({ reason: '正在等待' })}>
      <MarkdownText inlineMentions text="/review" labels={labels} />
    </AssistantSkillMentions>)
    const trigger = screen.getByRole('button', { name: '/review' })
    fireEvent.click(trigger)
    const add = screen.getByRole('menuitem', { name: zh['mention.insert'] })
    expect(add.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(add)
    expect(actions.insertSkill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: zh['mention.preview'] }))
    expect(preview).toHaveBeenCalledWith(review)
    expect(screen.getByRole('alert').textContent).toBe(zh['mention.failed'])
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps file preview available to a reader without permission to prompt', () => {
    const actions = props([review])
    render(<AssistantSkillMentions {...actions} useAccess={() => false}>
      <MarkdownText inlineMentions text={'`$review`'} labels={labels} />
    </AssistantSkillMentions>)
    fireEvent.click(screen.getByRole('button', { name: '$review' }))
    const add = screen.getByRole('menuitem', { name: zh['mention.insert'] })
    expect(add.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(add)
    expect(actions.insertSkill).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: zh['mention.preview'] }))
    expect(actions.previewSkill).toHaveBeenCalledWith(review)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
