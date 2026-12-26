/** Recent conversation section with the sidebar's organization controls. */
import { useCallback, useMemo, useState } from 'react'
import {
  IconArchiveOffOutlineRegular, IconArchiveCheckOutlineRegular, IconQueueOutlineRegular,
  IconSearchOutlineRegular, IconSlidersTwoOutlineRegular, Menu, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { deriveSidebarGroups, sidebarOrganizationOf } from './sidebar-organization.ts'
import { SidebarSectionFrame, SidebarSectionNameDialog, type SidebarSectionsProps } from './SidebarSections.tsx'
import { SidebarSessionRows } from './SidebarSessionRows.tsx'
import css from './SidebarSections.module.css'

const PAGE_SIZE = 20

/**
 * Render the remaining catalog after pins and named sections, with incremental disclosure.
 * @param props - browser data, viewing actions, Session menus and section-name request.
 * @returns the Recent section, including its empty heading.
 */
export function RecentSessions(props: SidebarSectionsProps) {
  const list = props.useSessions(state => state)
  const archived = props.useWorkspaces(state => state.archivedSessionIds)
  const pinned = props.useWorkspaces(state => state.pinnedSessionIds)
  const organization = props.useStore(sidebarOrganizationOf)
  const groupBy = props.useStore(state => state.groupBy)
  const archivedFilter = props.useStore(state => state.archivedFilter ?? 'default')
  const groups = useMemo(() => {
    const groups = deriveSidebarGroups(list, archivedFilter === 'default' ? archived : [], pinned, organization)
    return archivedFilter === 'only' ? { ...groups, recent: groups.recent.filter(id => archived.includes(id)) } : groups
  }, [list, archived, pinned, organization, archivedFilter])
  const [quota, setQuota] = useState(PAGE_SIZE)
  const visible = groups.recent.slice(0, quota)
  const { actions, requestSidebarSection, startSession } = props
  const toggle = useCallback((): void => {
    actions.setRecentCollapsed(!organization.recentCollapsed)
  }, [actions, organization.recentCollapsed])
  const create = useCallback((): void => { startSession() }, [startSession])
  const showMore = useCallback((): void => { setQuota(value => value + PAGE_SIZE) }, [])
  const showLess = useCallback((): void => { setQuota(PAGE_SIZE) }, [])
  const move = useCallback((sessionId: SessionId, beforeId?: SessionId): void => {
    const remaining = groups.recent.filter(id => id !== sessionId)
    const index = beforeId === undefined ? remaining.length : remaining.indexOf(beforeId)
    if (index < 0 || sessionId === beforeId) return
    actions.setRecentOrder([...remaining.slice(0, index), sessionId, ...remaining.slice(index)])
    actions.moveSessionToSidebarSection(sessionId, undefined, beforeId)
  }, [actions, groups.recent])
  const selectItem = useCallback((id: string): void => {
    if (id === 'new-section') requestSidebarSection()
    else if (id === 'group:workspace' || id === 'group:flat') {
      actions.setGroupBy(id === 'group:workspace' ? 'workspace' : 'flat')
      actions.setShowProjects(id === 'group:workspace')
    } else if (id === 'sort:updated' || id === 'sort:manual') {
      actions.setRecentSort(id === 'sort:updated' ? 'updated' : 'manual', groups.recent)
    } else if (id === 'labels:projects') {
      if (!organization.showProjects && groupBy === 'flat') actions.setGroupBy('workspace')
      actions.setShowProjects(!organization.showProjects)
    }
  }, [actions, groupBy, groups.recent, organization.showProjects, requestSidebarSection])
  return <>
    {props.wide && <SidebarSectionFrame {...props} title={props.t('section.recent')} sectionId="recent"
      expanded={!organization.recentCollapsed} onToggle={toggle}
      onNew={create} onAppend={move} trailing={<>
        <Tooltip label={props.t('sidebar.search')} side="bottom" portal>
          <button type="button" className={css.iconButton} aria-label={props.t('sidebar.search')} data-sidebar-search-trigger=""
            onClick={props.requestSearch}><IconSearchOutlineRegular size={16} /></button>
        </Tooltip>
        <SidebarFilterMenu {...props} />
      </>}
      menuItems={[
        { id: 'organize', label: props.t('sidebar.organize'), submenu: [
          { id: 'group:workspace', label: props.t('sidebar.groupBy.workspace') },
          { id: 'group:flat', label: props.t('sidebar.groupBy.flat') },
        ] },
        { id: 'sort', label: props.t('sidebar.sort'), submenu: [
          { id: 'sort:updated', label: props.t('sidebar.sort.updated') },
          { id: 'sort:manual', label: props.t('sidebar.sort.manual') },
        ] },
        { type: 'label', id: 'labels', text: props.t('sidebar.labels') },
        { id: 'labels:projects', label: props.t('sidebar.labels.projects') },
        { type: 'separator', id: 'section-divider' },
        { id: 'new-section', label: props.t('sidebar.newSection') },
      ]}
      selectedIds={[
        groupBy === 'flat' && !organization.showProjects ? 'group:flat' : 'group:workspace',
        `sort:${organization.recentSort}`,
        ...organization.showProjects ? ['labels:projects'] : [],
      ]}
      onMenuSelect={selectItem}>
      <div className={css.dropArea}>
        <SidebarSessionRows {...props} sessionIds={visible} source="recent" onMove={move} archivedFilter={archivedFilter} />
      </div>
      {groups.recent.length > quota && <button type="button" className={css.showMore}
        onClick={showMore}>{props.t('sidebar.showMore')}</button>}
      {quota > PAGE_SIZE && groups.recent.length > PAGE_SIZE && <button type="button" className={css.showMore}
        onClick={showLess}>{props.t('sidebar.showLess')}</button>}
    </SidebarSectionFrame>}
  </>
}

/** Global creation request host; it stays mounted even when search or the rail hides Recent. */
export function SidebarSectionCreateDialog(props: SidebarSectionsProps) {
  const request = props.useSidebarSectionRequest(state => state)
  const organization = props.useStore(sidebarOrganizationOf)
  const { actions, closeSidebarSectionRequest } = props
  const save = useCallback((title: string): void => {
    if (request === null) return
    const id = randomUUID()
    actions.createSidebarSection(id, title)
    if (request.sessionId !== undefined) actions.moveSessionToSidebarSection(request.sessionId, id)
    closeSidebarSectionRequest()
  }, [actions, closeSidebarSectionRequest, request])
  return request === null ? null : <SidebarSectionNameDialog key={request.sequence} t={props.t}
    title={props.t('sidebar.newSection')} existingNames={organization.sections.map(section => section.title)}
    onClose={closeSidebarSectionRequest} onSave={save} />
}

/** Archived visibility remains a separate control beside the Recent menu. */
function SidebarFilterMenu(props: SidebarSectionsProps) {
  const [open, setOpen] = useState(false)
  const filter = props.useStore(state => state.archivedFilter ?? 'default')
  const { actions } = props
  const close = useCallback((): void => { setOpen(false) }, [])
  const toggle = useCallback((): void => { setOpen(value => !value) }, [])
  const selectFilter = useCallback((id: string): void => {
    if (id === 'default' || id === 'show' || id === 'only') actions.setArchivedFilter(id)
    close()
  }, [actions, close])
  return <Menu open={open} onClose={close} portal autoFocus align="end"
    selectedId={filter} items={[
      { id: 'default', label: props.t('viewOptions.hideArchived'), icon: <IconArchiveOffOutlineRegular /> },
      { id: 'show', label: props.t('viewOptions.showArchived'), icon: <IconQueueOutlineRegular /> },
      { id: 'only', label: props.t('viewOptions.onlyArchived'), icon: <IconArchiveCheckOutlineRegular /> },
    ]} onSelect={selectFilter} anchor={<Tooltip label={props.t('sidebar.filter')} side="bottom" portal>
      <button type="button" className={css.iconButton} aria-haspopup="menu" aria-expanded={open}
        aria-label={props.t('sidebar.filter')} onClick={toggle}>
        <IconSlidersTwoOutlineRegular size={16} />
      </button>
    </Tooltip>} />
}
