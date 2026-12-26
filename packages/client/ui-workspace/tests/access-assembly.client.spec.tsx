// @vitest-environment jsdom
/**
 * Workspace header actions under a non-owner access snapshot, through the assembled renderer.
 *
 * Hand-built row props spread allow-all access Hooks, so they cannot show that the browsing region
 * reads the Hooks a page actually binds. This spec replaces the runtime's allow-all access row with the
 * remote-access snapshot owner itself and renders the real slot tree, so the Workspace access Hooks
 * are the renderer's bindings over one non-owner snapshot.
 */
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import type { AccessEffect, RemoteEndpoint, TypertResourceKind } from '@deepseek-ai/dsh-api-remote-access/client'
import { ClientAccessState } from '@deepseek-ai/dsh-api-remote-access/src/client/state.ts'
import { whenAllowed } from '@deepseek-ai/dsh-api-remote-access/src/client/when-allowed.ts'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { allowAllAccessPlugin, SlotTestRuntime, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { SECTION_HOOK_CONTEXT, SECTION_INJECT } from './section-scroller.client.ts'

usePinnedBrowserLanguages('zh-CN')

afterEach(cleanup)
beforeEach(() => { localStorage.clear() })

/** Test-owned shell role: declares and renders the browsing region and the frame-wide overlay list its dialogs mount in. */
type FrameProps = PropsRenderSlots<'sidebar.workspaces' | 'shell.overlay'>
function SidebarFrame({ renderSlot }: FrameProps) {
  return (
    <>
      {renderSlot('sidebar.workspaces', { wide: true, collapsed: false, expandSidebar: () => {} }, { hookContext: SECTION_HOOK_CONTEXT })}
      {renderSlot('shell.overlay', {})}
    </>
  )
}

const WORKSPACE = 'w1' as WorkspaceId
const BLANK_SESSION = 'workspace-blank' as SessionId

/**
 * The assembled browsing region over one Workspace, answering access from one snapshot owner.
 * @param access - Snapshot owner the page's access Hooks read.
 * @returns The runtime.
 */
async function bench(access: ClientAccessState, options: { ungroupedSession?: SessionId } = {}) {
  const runtime = await SlotTestRuntime.create()
  await Promise.all([...runtime.ctx.registry.get(allowAllAccessPlugin)?.fibers ?? []].map(fiber => fiber.dispose()))
  await runtime.ctx.plugin({
    name: 'access-assembly:snapshot-access',
    inject: ['slots'],
    apply(ctx) {
      ctx.provide('remoteAccess', {
        source: (kind: TypertResourceKind, id: string, action: string) => access.resource(kind, id, action),
        whenAccess: (action: RemoteEndpoint, callback: () => AccessEffect) =>
          whenAllowed(ctx, access.global(action), callback, `access-assembly: ${action}`),
      })
      ctx.slots.provideRoot({ keyedHooks: { remoteAccess: action => access.global(action) } })
    },
  }).await()
  runtime.ctx.provide('shortcuts', { register: () => () => {}, catalog: createSnapshotStore([]) })
  runtime.ctx.provide('uiConversation', {})
  runtime.ctx.provide('layout', { selectPanel: vi.fn(), beginNavigation: () => new AbortController().signal })
  runtime.releaseWorkspaceSource()
  runtime.remote.provideNamespaces({
    directoryPicker: {},
    session: {
      canOpenWorkspacePath: async () => ({ ok: true, value: true }),
      openWorkspacePath: async () => ({ ok: true, value: { opened: true } }),
    },
  })
  const locale = new LocaleRuntime(runtime.ctx)
  // The locale plugin's apply registers the shared vocabulary the dialogs read.
  locale.register('common', { zh: commonZh, en: commonEn })
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  // Initial navigation restores the Workspace through the real Session fixture contract.
  // A successful create must name a catalogued Session that can subsequently be retained.
  await runtime.sessions.add({
    id: BLANK_SESSION,
    summary: { blank: true, cwd: '/projects/project' },
    snapshot: { blank: true },
  })
  const create = vi.fn<Parameters<typeof runtime.sessions.stubCreate>[0]>(async () => BLANK_SESSION)
  runtime.sessions.stubCreate(create)
  if (options.ungroupedSession !== undefined) {
    await runtime.sessions.add({
      id: options.ungroupedSession,
      summary: { title: 'Loose', displayTitle: 'Loose', cwd: '/elsewhere' },
    })
  }
  await runtime.workspaces.update((draft) => {
    draft.items = [{
      workspaceId: WORKSPACE, defaultEnvironmentId: 'env-project' as EnvironmentId, title: 'Project', path: '/projects/project',
      sessionIds: [BLANK_SESSION], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }]
  })
  await runtime.root.declare(
    {
      'sidebar.workspaces': { kind: 'single', scope: 'root', inject: SECTION_INJECT },
      'shell.overlay': { kind: 'list', scope: 'root' },
    } as never,
    SidebarFrame as never,
  )
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.mount({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10 }))
  await waitFor(() => {
    expect(create).toHaveBeenCalledExactlyOnceWith({ workspaceId: WORKSPACE, sessionId: BLANK_SESSION })
    expect(runtime.sessions.retainInfo(BLANK_SESSION).getSnapshot().retainedBy.mainView).toBe(1)
  })
  return runtime
}

describe('Workspace header actions under the page access snapshot', () => {
  it('offers New Session, the Workspace menu, and the drag handle only where the snapshot grants them', async () => {
    const access = new ClientAccessState({
      type: 'baseline',
      owner: false,
      grants: [{ resource: { kind: 'workspace', id: WORKSPACE }, actions: ['workspace/follow'] }],
    })
    const runtime = await bench(access)
    try {
      runtime.renderRoot()
      const header = await screen.findByRole('treeitem', { name: /Project/ })
      expect(screen.queryByRole('button', { name: '在“Project”中新建会话' })).toBeNull()
      expect(screen.getByRole('button', { name: '工作区“Project”的操作' })).toBeTruthy()
      const target = { kind: 'workspace' as const, value: { workspaceId: WORKSPACE, path: '/projects/project', displayTitle: 'Project' } }
      const deniedMenu = runtime.ctx.contextMenus.resolve(target)
      await deniedMenu.ready
      expect(deniedMenu.source.getSnapshot()).toEqual([])
      deniedMenu.dispose()
      expect(header.getAttribute('draggable')).toBe('false')

      // The Workspace's own grant moves its actions; the global answer is never consulted for them.
      act(() => {
        access.update({
          type: 'upsert',
          grant: {
            resource: { kind: 'workspace', id: WORKSPACE },
            actions: ['session/create', 'workspace/follow', 'workspace/insertBefore', 'workspace/rename'],
          },
        })
      })
      expect(screen.getByRole('button', { name: '在“Project”中新建会话' })).toBeTruthy()
      expect(screen.getByRole('button', { name: '工作区“Project”的操作' })).toBeTruthy()
      expect(screen.getByRole('treeitem', { name: /Project/ }).getAttribute('draggable')).toBe('true')

      // The rename grant offers Edit workspace, which opens the dialog in the frame-wide overlay.
      const grantedMenu = runtime.ctx.contextMenus.resolve(target)
      await grantedMenu.ready
      expect(grantedMenu.source.getSnapshot().map(item => item.id)).toEqual(['workspace.edit/edit'])
      act(() => { grantedMenu.select('workspace.edit/edit') })
      expect(screen.getByRole('dialog', { name: '编辑工作区' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '取消' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      grantedMenu.dispose()

      // A menu resolved under the grant asks again at selection: a grant withdrawn meanwhile opens nothing.
      const staleMenu = runtime.ctx.contextMenus.resolve(target)
      await staleMenu.ready
      act(() => { access.replace({ type: 'baseline', owner: false, grants: [] }) })
      act(() => { staleMenu.select('workspace.edit/edit') })
      expect(screen.queryByRole('dialog')).toBeNull()
      staleMenu.dispose()

      // The owner's snapshot answers every action.
      act(() => { access.replace({ type: 'baseline', owner: true }) })
      expect(screen.getByRole('button', { name: '在“Project”中新建会话' })).toBeTruthy()
    } finally {
      await runtime.dispose()
    }
  })

  it('updates the open Move to section menu when the target Session grant changes', async () => {
    const access = new ClientAccessState({ type: 'baseline', owner: false, grants: [] })
    const sessionId = 'loose' as SessionId
    const resource = { kind: 'session', id: sessionId } as const
    const runtime = await bench(access, { ungroupedSession: sessionId })
    const menu = runtime.ctx.contextMenus.resolve({ kind: 'session', value: { sessionId, displayTitle: 'Loose' } })
    try {
      await menu.ready
      const move = () => menu.source.getSnapshot().find(item => item.label === '移至分区')
      expect(move()).toBeUndefined()

      access.update({ type: 'upsert', grant: { resource, actions: ['workspace/insertSessionBefore'] } })
      expect(move()?.children?.map(item => item.label)).toEqual(['最近', '新建分区'])

      access.update({ type: 'remove', resource })
      expect(move()).toBeUndefined()

      access.replace({ type: 'baseline', owner: true })
      expect(move()?.children?.map(item => item.label)).toEqual(['最近', '新建分区'])
    } finally {
      menu.dispose()
      await runtime.dispose()
    }
  })

  it('never offers New Session on the Ungrouped header, even under a global grant', async () => {
    const access = new ClientAccessState({ type: 'baseline', owner: false, grants: [] })
    const runtime = await bench(access, { ungroupedSession: 'loose' as SessionId })
    try {
      runtime.renderRoot()
      await screen.findByText('未分组')
      expect(screen.queryByRole('button', { name: '在“未分组”中新建会话' })).toBeNull()
      act(() => {
        access.update({ type: 'upsert', grant: { resource: { kind: 'global' }, actions: ['session/create'] } })
      })
      expect(screen.queryByRole('button', { name: '在“未分组”中新建会话' })).toBeNull()
    } finally {
      await runtime.dispose()
    }
  })
})
