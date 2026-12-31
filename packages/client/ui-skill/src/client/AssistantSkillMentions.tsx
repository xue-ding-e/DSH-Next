/** Assistant references use the active Session's human-invocable skills. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { SkillEntry } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerBlock } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  MarkdownDelegateProvider, Menu, MenuItemButton, ReferenceChip, useMarkdownDelegate, type MarkdownDelegate,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HocShare, HostObservable, InjectFace, PropsLocale, PropsRuntime, SlotMap } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './AssistantSkillMentions.module.css'

/** Actions recheck the displayed catalog entry and the original Session binding on activation. */
export interface AssistantSkillsInjected {
  hooks: {
    skillCatalog: HostObservable<readonly SkillEntry[] | undefined>
    composerBlock: HostObservable<ComposerBlock | undefined>
  }
  /** Share the slash source's catalog fetch when the view mounts or its catalog expires. */
  warmCatalog: () => void
  /** Preview the provider's file in the Sidebar. */
  previewSkill: (skill: SkillEntry) => boolean
  /** Insert the literal slash token and return focus without submitting. */
  insertSkill: (skill: SkillEntry) => boolean
}

type MentionsSlot = 'conversation.chat.markdown.mentions'
type MentionsProps = HocShare<SlotMap[MentionsSlot]> & InjectFace<AssistantSkillsInjected>
  & Pick<PropsRuntime<MentionsSlot>, 'useInput' | 'useSession' | 'useAccess'> & PropsLocale<'skill'>
type SkillActions = Omit<MentionsProps, 'children' | 'useSkillCatalog' | 'warmCatalog'>

// Allow adjoining CJK prose and punctuation, but never match part of a path or identifier.
const TOKEN = /(?<![\w./\\$@#=:~-])[/$][a-z0-9]+(?:-[a-z0-9]+)*(?![\w/\\$#-]|[.?][\w%]|:\d)/gu

/**
 * Decorate standalone names and single-token inline code without changing the logged Markdown.
 * @param props - Chat content, Session reads, and catalog-backed actions.
 * @returns The original flow with its enclosing navigation handlers and optional skill mentions.
 */
export function AssistantSkillMentions({
  children, useSkillCatalog, warmCatalog, previewSkill, insertSkill, useInput, useSession, useAccess, useComposerBlock, t,
}: MentionsProps) {
  const delegate = useMarkdownDelegate()
  const catalog = useSkillCatalog(entries => entries)
  useEffect(() => {
    if (catalog === undefined) warmCatalog()
  }, [catalog, warmCatalog])
  const renderInline = useMemo<MarkdownDelegate['renderInline']>(() => {
    if (!catalog?.length) return delegate.renderInline
    const byName = new Map(catalog.map(skill => [skill.name, skill]))
    const actions = { previewSkill, insertSkill, useInput, useSession, useAccess, useComposerBlock, t }
    return (value, kind) => {
      const parts: ReactNode[] = []
      let start = 0
      for (const match of value.matchAll(TOKEN)) {
        if (kind === 'inlineCode' && match[0] !== value) break
        const skill = byName.get(match[0].slice(1))
        if (skill === undefined) continue
        if (match.index > start) parts.push(value.slice(start, match.index))
        parts.push(<SkillMention key={`${match.index}:${skill.name}`} raw={match[0]} skill={skill} {...actions} />)
        start = match.index + match[0].length
      }
      if (start === 0) return delegate.renderInline?.(value, kind)
      if (start < value.length) parts.push(value.slice(start))
      return parts
    }
  }, [catalog, delegate.renderInline, previewSkill, insertSkill, useInput, useSession, useAccess, useComposerBlock, t])
  return <MarkdownDelegateProvider {...delegate} renderInline={renderInline}>{children}</MarkdownDelegateProvider>
}

function SkillMention({ skill, raw, previewSkill, insertSkill, useInput, useSession, useAccess, useComposerBlock, t }:
  SkillActions & { skill: SkillEntry; raw: string }) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const plain = useInput(input => input.phase === 'plain')
  const removed = useSession(session => session.removed)
  const blocked = useComposerBlock(block => block?.reason)
  const canPrompt = useAccess('session/prompt')
  const activate = useCallback((action: (entry: SkillEntry) => boolean) => {
    if (action(skill)) setOpen(false)
    else setFailed(true)
  }, [skill])
  const close = useCallback(() => { setOpen(false) }, [])
  const toggle = useCallback(() => { setFailed(false); setOpen(current => !current) }, [])
  const selectInsert = useCallback(() => { activate(insertSkill) }, [activate, insertSkill])
  const selectPreview = useCallback(() => { activate(previewSkill) }, [activate, previewSkill])
  return <Menu open={open} portal autoFocus className={css.trigger} onClose={close}
    anchor={<ReferenceChip appearance="skill" label={raw} title={skill.description} menuOpen={open}
      onActivate={toggle} />}>
    <div className={css.summary}>
      <div className={css.name}>/{skill.name}{!skill.modelInvocable && ` · ${t('menu.userOnly')}`}</div>
      <div>{skill.description}</div>
      {skill.whenToUse && skill.whenToUse !== skill.description && <div>{skill.whenToUse}</div>}
      {failed && <div role="alert" className={css.error}>{t('mention.failed')}</div>}
    </div>
    <MenuItemButton separatorBefore disabled={!canPrompt || removed || !plain || blocked !== undefined}
      disabledReason={blocked ?? t('mention.disabled')} onSelect={selectInsert}>
      {t('mention.insert')}
    </MenuItemButton>
    {skill.path !== undefined && <MenuItemButton onSelect={selectPreview}>
      {t('mention.preview')}
    </MenuItemButton>}
  </Menu>
}
