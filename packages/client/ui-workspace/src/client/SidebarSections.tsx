/** Sidebar section headings, custom groups, and the global pinned conversation projection. */
import { useCallback, useId, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, FocusEvent, KeyboardEvent, ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconChevronDownOutlineRegular, IconEllipsisOutlineRegular, IconNewChatOutlineRegular,
  Input, Menu, Modal, Tooltip, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceBrowserProps } from './contract/slots.ts'
import { deriveSidebarGroups, sidebarOrganizationOf, type SidebarSection } from './sidebar-organization.ts'
import { isSidebarSessionDrag, sidebarSessionDrop, SidebarSessionRows, type SidebarSessionProps } from './SidebarSessionRows.tsx'
import css from './SidebarSections.module.css'

/** Framework data and viewing actions shared by the three sidebar projections. */
export type SidebarSectionsProps = SidebarSessionProps & Pick<WorkspaceBrowserProps,
  'wide' | 'useStore' | 'actions' | 'startSession' | 'requestSidebarSection'
  | 'useSidebarSectionRequest' | 'closeSidebarSectionRequest' | 'requestSearch' | 'useRemoteAccess'>

function allowSessionDrop(event: DragEvent<HTMLDivElement>): void {
  if (!isSidebarSessionDrag(event)) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
}

function selectName(event: FocusEvent<HTMLInputElement>): void {
  event.currentTarget.select()
}

/**
 * Render a collapsible heading and its content in the same scrolling list.
 * @param props - section identity, expanded state, menu actions and content.
 * @returns the section with portaled menus and independent header hit targets.
 */
export function SidebarSectionFrame({ title, sectionId, expanded, onToggle, onNew, menuItems = [], selectedIds,
  onMenuSelect, children, trailing, onAppend, ...props }: Pick<SidebarSectionsProps, 't' | 'useSessions' | 'useRemoteAccess'> & {
    title: string
    sectionId: string
    expanded: boolean
    onToggle: () => void
    onNew?: (() => void) | undefined
    menuItems?: readonly MenuEntry[]
    selectedIds?: readonly string[] | undefined
    onMenuSelect?: ((id: string) => void) | undefined
    children: ReactNode
    trailing?: ReactNode
    onAppend?: ((sessionId: SessionId) => void) | undefined
  }) {
  const headingId = useId()
  const bodyId = useId()
  const [menuOpen, setMenuOpen] = useState(false)
  const list = props.useSessions(state => state)
  const canStartSession = props.useRemoteAccess('session/create')
  const closeMenu = useCallback((): void => { setMenuOpen(false) }, [])
  const toggleMenu = useCallback((): void => { setMenuOpen(value => !value) }, [])
  const selectItem = useCallback((id: string): void => {
    onMenuSelect?.(id)
    closeMenu()
  }, [closeMenu, onMenuSelect])
  const appendDrop = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (onAppend === undefined || !isSidebarSessionDrag(event)) return
    event.preventDefault()
    event.stopPropagation()
    const dropped = sidebarSessionDrop(event, list)
    if (dropped !== undefined && (sectionId !== 'pinned' || dropped.source === 'pinned')) onAppend(dropped.sessionId)
  }, [list, onAppend, sectionId])
  return <section className={clsx(css.section, !expanded && css.collapsed)} aria-labelledby={headingId}
    data-sidebar-section={sectionId} data-sidebar-recent={sectionId === 'recent' ? '' : undefined}>
    <div className={css.header} data-sidebar-section-header="">
      <button type="button" id={headingId} className={css.heading} aria-expanded={expanded} aria-controls={bodyId}
        onClick={onToggle}>
        <span className={css.headingText}>{title}</span>
        <IconChevronDownOutlineRegular className={css.chevron} size={12} />
      </button>
      <span className={css.headerActions}>
        {menuItems.length > 0 && <Menu open={menuOpen} onClose={closeMenu} portal autoFocus
          items={menuItems} selectedIds={selectedIds} listClassName={css.menu} align="end"
          onSelect={selectItem}
          anchor={<Tooltip label={props.t('sidebar.section.actions', { name: title })} side="bottom" portal>
            <button type="button" className={css.iconButton} aria-label={props.t('sidebar.section.actions', { name: title })}
              aria-haspopup="menu" aria-expanded={menuOpen} onClick={toggleMenu}>
              <IconEllipsisOutlineRegular size={16} />
            </button>
          </Tooltip>} />}
        {trailing}
        {canStartSession && onNew !== undefined && <Tooltip label={props.t('actions.newSession')} side="bottom" portal>
          <button type="button" className={css.iconButton} aria-label={props.t('actions.newSession')} onClick={onNew}>
            <IconNewChatOutlineRegular size={16} />
          </button>
        </Tooltip>}
      </span>
    </div>
    <div id={bodyId} className={css.body} aria-hidden={!expanded}
      onDragOver={onAppend === undefined ? undefined : allowSessionDrop}
      onDrop={onAppend === undefined ? undefined : appendDrop}>
      <div className={css.bodyClip}>{children}</div>
    </div>
  </section>
}

/** Complete-order move for the local pinned projection, including entries outside the current visible quota. */
function reordered(ids: readonly SessionId[], sessionId: SessionId, beforeId?: SessionId): SessionId[] {
  if (!ids.includes(sessionId) || sessionId === beforeId) return [...ids]
  const remaining = ids.filter(id => id !== sessionId)
  const index = beforeId === undefined ? remaining.length : remaining.indexOf(beforeId)
  if (index < 0) return [...ids]
  return [...remaining.slice(0, index), sessionId, ...remaining.slice(index)]
}

/** Global pin set rendered before Projects, without changing Workspace membership. */
export function PinnedSessions(props: SidebarSectionsProps) {
  const list = props.useSessions(state => state)
  const archived = props.useWorkspaces(state => state.archivedSessionIds)
  const pinned = props.useWorkspaces(state => state.pinnedSessionIds)
  const organization = props.useStore(sidebarOrganizationOf)
  const groups = useMemo(() => deriveSidebarGroups(list, archived, pinned, organization), [list, archived, pinned, organization])
  const { actions } = props
  const toggle = useCallback((): void => {
    actions.setPinnedCollapsed(!organization.pinnedCollapsed)
  }, [actions, organization.pinnedCollapsed])
  const move = useCallback((sessionId: SessionId, beforeId?: SessionId): void => {
    actions.setSidebarPinnedOrder(reordered(groups.pinned, sessionId, beforeId))
  }, [actions, groups.pinned])
  if (!props.wide || groups.pinned.length === 0) return null
  return <SidebarSectionFrame {...props} title={props.t('section.pinned')} sectionId="pinned"
    expanded={!organization.pinnedCollapsed} onToggle={toggle}
    onAppend={move}>
    <SidebarSessionRows {...props} sessionIds={groups.pinned} source="pinned" onMove={move} />
  </SidebarSectionFrame>
}

/** One keyed section owns the callbacks bound to its identity and current neighbors. */
function CustomSection({ section, sessionIds, canCreate, previousId, downBeforeId, last, onRename, onDelete,
  ...props }: SidebarSectionsProps & {
    section: SidebarSection
    sessionIds: readonly SessionId[]
    canCreate: boolean
    previousId: string | undefined
    downBeforeId: string | undefined
    last: boolean
    onRename: (section: SidebarSection) => void
    onDelete: (section: SidebarSection) => void
  }) {
  const { actions, startSession } = props
  const move = useCallback((sessionId: SessionId, beforeId?: SessionId): void => {
    actions.moveSessionToSidebarSection(sessionId, section.id, beforeId)
  }, [actions, section.id])
  const toggle = useCallback((): void => {
    actions.setSidebarSectionCollapsed(section.id, !section.collapsed)
  }, [actions, section.collapsed, section.id])
  const create = useCallback((): void => {
    startSession(undefined, { beforeOpen: (sessionId) => { actions.moveSessionToSidebarSection(sessionId, section.id) } })
  }, [actions, section.id, startSession])
  const selectItem = useCallback((id: string): void => {
    if (id === 'rename') onRename(section)
    else if (id === 'delete') onDelete(section)
    else if (id === 'up') actions.insertSidebarSectionBefore(section.id, previousId)
    else if (id === 'down') actions.insertSidebarSectionBefore(section.id, downBeforeId)
  }, [actions, downBeforeId, onDelete, onRename, previousId, section])
  return <SidebarSectionFrame {...props} title={section.title} sectionId={section.id}
    expanded={!section.collapsed} onToggle={toggle} onAppend={move} onNew={canCreate ? create : undefined}
    menuItems={[
      { id: 'rename', label: props.t('sidebar.section.rename') },
      { id: 'up', label: props.t('sidebar.section.moveUp'), disabled: previousId === undefined },
      { id: 'down', label: props.t('sidebar.section.moveDown'), disabled: last },
      { type: 'separator', id: 'delete-divider' },
      { id: 'delete', label: props.t('sidebar.section.delete'), danger: true },
    ]}
    onMenuSelect={selectItem}>
    <div className={css.dropArea}>
      {sessionIds.length === 0 ? <p className={css.empty}>{props.t('sidebar.section.empty')}</p>
        : <SidebarSessionRows {...props} sessionIds={sessionIds} source={section.id} onMove={move} />}
    </div>
  </SidebarSectionFrame>
}

/** Custom sections share the global Session menu and retain their content when deleted. */
export function SidebarCustomSections(props: SidebarSectionsProps) {
  const list = props.useSessions(state => state)
  const archived = props.useWorkspaces(state => state.archivedSessionIds)
  const pinned = props.useWorkspaces(state => state.pinnedSessionIds)
  const organization = props.useStore(sidebarOrganizationOf)
  const groups = useMemo(() => deriveSidebarGroups(list, archived, pinned, organization), [list, archived, pinned, organization])
  const [editing, setEditing] = useState<SidebarSection | null>(null)
  const [deleting, setDeleting] = useState<SidebarSection | null>(null)
  const canCreate = props.useWorkspaces(state => state.phase === 'ready' && state.items.length > 0)
  const { actions } = props
  const closeRename = useCallback((): void => { setEditing(null) }, [])
  const closeDelete = useCallback((): void => { setDeleting(null) }, [])
  const renameSection = useCallback((title: string): void => {
    if (editing === null) return
    actions.renameSidebarSection(editing.id, title)
    closeRename()
  }, [actions, closeRename, editing])
  const deleteSection = useCallback((): void => {
    if (deleting === null) return
    actions.deleteSidebarSection(deleting.id)
    closeDelete()
  }, [actions, closeDelete, deleting])
  if (!props.wide) return null
  return <>
    {groups.sections.map(({ section, sessionIds }, index) => (
      <CustomSection key={section.id} {...props} section={section} sessionIds={sessionIds} canCreate={canCreate}
        previousId={groups.sections[index - 1]?.section.id} downBeforeId={groups.sections[index + 2]?.section.id}
        last={index === groups.sections.length - 1} onRename={setEditing} onDelete={setDeleting} />
    ))}
    {editing !== null && <SidebarSectionNameDialog key={editing.id} t={props.t}
      title={props.t('sidebar.section.rename')} initialTitle={editing.title}
      existingNames={organization.sections.filter(section => section.id !== editing.id).map(section => section.title)}
      onClose={closeRename} onSave={renameSection} />}
    {deleting !== null && <Modal open title={props.t('sidebar.section.delete')} closeLabel={props.t('close')}
      description={props.t('sidebar.section.deleteDescription', { name: deleting.title })}
      onClose={closeDelete} footer={<>
        <Button variant="outline" onClick={closeDelete}>{props.t('cancel')}</Button>
        <Button variant="primary" onClick={deleteSection}>{props.t('sidebar.section.delete')}</Button>
      </>} />}
  </>
}

/** Captured section-name form; keyboard composition never submits the unfinished name. */
export function SidebarSectionNameDialog({ title, initialTitle = '', existingNames, onSave, onClose, t }:
  Pick<SidebarSectionsProps, 't'> & {
    title: string
    initialTitle?: string
    existingNames: readonly string[]
    onSave: (title: string) => void
    onClose: () => void
  }) {
  const [draft, setDraft] = useState(initialTitle)
  const composing = useRef(false)
  const trimmed = draft.trim()
  const duplicate = existingNames.some(name => name.trim().toLocaleLowerCase() === trimmed.toLocaleLowerCase())
  const blocked = trimmed === '' || duplicate
  const save = useCallback((): void => {
    if (!blocked) onSave(trimmed)
  }, [blocked, onSave, trimmed])
  const changeDraft = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    setDraft(event.currentTarget.value)
  }, [])
  const startComposition = useCallback((): void => { composing.current = true }, [])
  const endComposition = useCallback((): void => { composing.current = false }, [])
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || composing.current || event.nativeEvent.isComposing) return
    event.preventDefault()
    save()
  }, [save])
  return <Modal open title={title} closeLabel={t('close')} onClose={onClose} footer={<>
    <Button variant="outline" onClick={onClose}>{t('cancel')}</Button>
    <Button variant="primary" disabled={blocked} onClick={save}>{t('save')}</Button>
  </>}>
    <Input className={css.sectionInput ?? ''} data-modal-autofocus aria-label={t('sidebar.section.name')}
      value={draft} onFocus={selectName} onChange={changeDraft}
      onCompositionStart={startComposition} onCompositionEnd={endComposition} onKeyDown={handleKeyDown} />
    {duplicate && <p className={css.dialogError} role="alert">{t('sidebar.section.duplicate')}</p>}
  </Modal>
}
