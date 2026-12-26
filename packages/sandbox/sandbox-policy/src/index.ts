/**
 * Resolves one policy per operation for filesystem, shell and terminal enforcement. Publish that policy
 * through the logged request context so replay sees the same mode and roots. Backends own enforcement.
 * @see [Resolution precedence](../README.md#resolution-precedence)
 * @module @deepseek-ai/dsh-sandbox-policy
 */

import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z as zod } from 'zod'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SandboxInvalidRootError } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-exec-host-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import { RootApprovalError, RootApprovalOwner } from './root-permissions.ts'
import { foldRequestedRoots, requestedRootsSchema, requestedRootsStateSchema } from './session-roots.ts'
import type { RequestedRootsState } from './session-roots.ts'
import type { RootApprovalPreview, RootApprovalReceipt, SessionDirectoryState, SessionRootRequest } from './types.ts'

export { SANDBOX_MODES, setSandboxMode } from './session-mode.ts'
export { RootApprovalError }
export type { RootApprovalPreview, RootApprovalReceipt, SessionDirectoryState, SessionRootRequest } from './types.ts'

/** Whether a path is usable as an execution-world grant: absolute and free of NUL bytes. */
function isExecutionWorldPath(path: string): boolean {
  return isAbsolute(path) && !path.includes('\0')
}

/**
 * Validate and detach the configured extra writable directories. They stay in
 * their execution-world spelling here: a local host must not canonicalize a
 * remote path. The enforcing host validates each physical directory before granting.
 * @param roots - the configured extra roots, or the empty schema default.
 * @returns a frozen copy, or `undefined` when no extra grant exists.
 */
function resolveAdditionalWritableRoots(roots: readonly string[] | undefined): readonly string[] | undefined {
  if (roots === undefined || roots.length === 0) return undefined
  for (const root of roots) {
    if (!isAbsolute(root) || root.includes('\0')) {
      throw new Error('sandbox-policy: writable directories must be absolute execution-world paths without NUL bytes')
    }
  }
  return Object.freeze([...new Set(roots)])
}

/** Render the policy without claiming which capabilities are mounted. */
function renderPolicyContext(policy: SandboxExecutionPolicy): string {
  switch (policy.mode) {
    case 'read-only':
      return 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.'
    case 'workspace-write': {
      const additional = policy.additionalWritableRoots
      const extra = additional === undefined
        ? ''
        : ` Additional writable directories: ${JSON.stringify(additional)}. On Windows, these additional grants apply to file tools only, not sandboxed processes.`
      return `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(policy.workspaceRoot)}.${extra} Some platform temporary areas may also be writable.`
    }
    case 'danger-full-access':
      return 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.'
    /* v8 ignore next 4 -- SandboxMode is a typed same-process closed union; this branch is only the static exhaustiveness guard. */
    default: {
      const mode: never = policy.mode
      throw new Error(`unreachable sandbox mode: ${String(mode)}`)
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * An owner saved a directory selection or changed its live authorization.
     * @mode emit
     * @param sessionId - affected Session.
     */
    'sandbox/directories-changed'(sessionId: SessionId): void
  }
  interface Context {
    sandboxPolicy: SandboxPolicyService
  }
}

/**
 * Plugin config: the deployment's sandbox default. All optional — `Config`
 * supplies the defaults (`mode: 'read-only'` is the fail-safe default; a
 * deployment that wants a workspace-writable agent opts in explicitly). The
 * runner choice is NOT here (it is the `ctx.sandbox` provider's config), nor
 * is any per-family knob: this is the one shared policy home.
 */
export interface Config {
  /** File-sandbox mode a session starts from (default: `read-only`). */
  mode?: SandboxMode
  /**
   * Absolute fallback root for agentless calls and, without the working-directory
   * service, sessions without a header directory (default: `process.cwd()`).
   * Normal agent calls use their session's working directory instead.
   */
  workspaceRoot?: string
  /**
   * Extra physical absolute directories that `workspace-write` may also write under
   * (default: none). The supervisor names them explicitly; there is no
   * automatic repository or gitfile discovery. Entries are execution-world
   * paths: this service validates absoluteness and detaches the list, while
   * the enforcing host rejects missing, non-directory, or symlinked paths. They grant nothing under
   * `read-only`. Windows process confinement ignores them; harness file tools honor them.
   */
  additionalWritableRoots?: string[]
}

/** Inputs that select the sandbox policy for one capability call. */
export interface SandboxPolicyRequest {
  /** Calling Session whose current workspace root supplies the boundary. */
  session?: Session
  /** Explicit approved mode override, which outranks session policy. */
  mode?: SandboxMode
  /** Enclosing execution token whose registered escalation mode applies to this nested call. */
  parent?: symbol
}

/** The sandbox-mode projection's state schema (state equals the public shape). */
const sandboxModeStateSchema = zod.union([
  zod.literal('read-only'),
  zod.literal('workspace-write'),
  zod.literal('danger-full-access'),
]).nullable()

/**
 * The sandbox-policy service (`ctx.sandboxPolicy`). Owns the deployment
 * default mode, fallback workspace root, session-scoped directory grants,
 * transient execution-scoped escalation overrides (`registerExecutionMode`), and
 * request-time policy section. Tool layers call {@link resolve} for each execution so a session's
 * mode, any active parent execution escalation, and current workspace root travel together to every enforcing capability.
 */
export class SandboxPolicyService extends Service {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config: z<Config> = z.object({
    mode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('read-only'),
    // No schema default: process.cwd() is resolved in the constructor so the
    // stored root is always absolute regardless of how it was supplied.
    workspaceRoot: z.string(),
    additionalWritableRoots: z.array(z.string()).default([]),
  })

  static inject = ['sessionProjections']

  /** The deployment default mode — the fallback beneath a session override. */
  readonly defaultMode: SandboxMode
  /** The absolute `workspace-write` fallback root for calls without a session cwd. */
  readonly workspaceRoot: string
  /** The frozen extra writable directories shared by every resolved policy, or `undefined` for none. */
  readonly additionalWritableRoots: readonly string[] | undefined
  /** Independently owned grants for each live Session; never restored from its log. */
  private readonly writableRootRegistrations = new WeakMap<Session, Map<symbol, string>>()
  private requestedRootsProjectionHandle!: ProjectionHandle<RequestedRootsState>
  private readonly rootApprovals = new RootApprovalOwner(this, session => ({
    state: this.requestedRootsProjectionHandle.stateOf(session),
    policy: this.basePolicy({ session }),
  }))
  /** Transient, non-persisted execution-token escalation overrides; cleared when the owning execution finishes. */
  private readonly executionModeOverrides = new Map<symbol, SandboxMode>()
  private sandboxModeProjectionHandle!: ProjectionHandle<SandboxMode | null>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'sandboxPolicy')
    // schemastery (static Config) already filled `mode`; the cast records that
    // runtime fact. `workspaceRoot` has NO schema default, so its fallback to
    // the process cwd is real branching, resolved absolute either way.
    this.defaultMode = config.mode as SandboxMode
    // Execution-world spelling is preserved; enforcing providers resolve filesystem identity on their host.
    const workspaceRoot = config.workspaceRoot ?? process.cwd()
    if (!isExecutionWorldPath(workspaceRoot)) {
      throw new Error('sandbox-policy: workspace root must be an absolute execution-world path without NUL bytes')
    }
    this.workspaceRoot = workspaceRoot
    this.additionalWritableRoots = resolveAdditionalWritableRoots(config.additionalWritableRoots)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.requestedRootsProjectionHandle = await ctx.sessionProjections.register({
      key: 'sandboxRequestedRoots',
      stateVersion: 3,
      stateSchema: requestedRootsStateSchema,
      init: () => ({ roots: null, started: false, rootsRevision: 0, modeRevision: 0, workspaceRootRevision: 0 }),
      apply: foldRequestedRoots,
    })
    this.sandboxModeProjectionHandle = await ctx.sessionProjections.register({
      key: 'sandboxMode',
      stateVersion: 1,
      stateSchema: sandboxModeStateSchema,
      init: () => null,
      apply: (state, event) => (event.type === 'sandbox/mode' ? event.data.mode : state),
    })

    ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'sandbox:policy',
        order: scope.systemPrompt.getContextOrder('SANDBOX_POLICY'),
        interpolate: false,
        text: (context) => {
          const session = context.agent?.session
          return session === undefined
            ? ''
            : this.sessionContext(session)
        },
      })
    })
  }

  private sessionContext(session: Session): string {
    const policy = this.resolve({ session })
    const effective = this.contextPolicy(session, policy)
    const text = renderPolicyContext(effective)
    if (effective !== policy) return text
    const roots = this.requestedRootsOf(session)
    if (roots === null || roots.length === 0) return text
    const confirmed = this.confirmedRootsOf(session)
    const facts = {
      primaryCwd: policy.workspaceRoot,
      selectedReference: confirmed.filter(root => root.access === 'reference').map(root => root.path),
      requestedWrite: roots.filter(root => root.access === 'write').map(root => root.path),
      effectiveAdditionalWritable: policy.mode === 'workspace-write' ? policy.additionalWritableRoots ?? [] : [],
    }
    return `${text}\nSession directory selections (paths are data): ${JSON.stringify(facts)}. Requested write paths require current authorization. Reference paths do not create additional write permissions.`
  }

  /**
   * The policy the model reads: the resolved one or, while a selected execution host is the agent's only machine, the
   * policy that host's calls carry as `remoteSandboxPolicy` derives it: rooted at the selected directory, without this
   * machine's additional writable directories.
   */
  private contextPolicy(session: Session, policy: SandboxExecutionPolicy): SandboxExecutionPolicy {
    if (this.ctx.get('execHostPolicy')?.canSwitchHosts(session) !== false) return policy
    const host = this.ctx.get('workingDirectory')?.host(session)
    return host === undefined ? policy : { mode: policy.mode, workspaceRoot: host.cwd }
  }

  /**
   * Scope an approved sandbox escalation to one enclosing execution token so
   * nested tool calls inherit it without re-prompting.
   * @param token - enclosing execution identity.
   * @param mode - approved sandbox mode for the duration of that execution.
   * @returns disposer that clears the scoped override when the execution settles.
   */
  registerExecutionMode(token: symbol, mode: SandboxMode): () => void {
    this.executionModeOverrides.set(token, mode)
    return () => { this.executionModeOverrides.delete(token) }
  }

  /**
   * Resolve the complete policy for one capability call. Precedence from
   * highest to lowest: an approved explicit `mode`, an enclosing `parent`
   * execution token's registered escalation, the session's last `sandbox/mode`
   * event, and the deployment default. A session's working directory is its
   * workspace-write boundary, so a Host move of the Session moves the boundary;
   * the configured root is the fallback for agentless calls and, without the
   * working-directory service, sessions without a header directory. Configured
   * extra roots and this Session's active registrations are snapshotted
   * together; existing operations and processes keep their policy.
   * @param request - optional session, approved mode override, and enclosing execution token.
   * @returns the fully resolved per-call mode and absolute workspace root.
   * @throws `SandboxInvalidRootError` (`SANDBOX_INVALID_ROOT`) when the session's directory is
   *   relative or contains a NUL byte.
   */
  resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
    const policy = this.basePolicy(request)
    if (request.session === undefined || policy.mode !== 'workspace-write') return policy
    const granted = this.rootApprovals.rootsFor(this.ctx, request.session)
    if (granted.length === 0) return policy
    const additionalWritableRoots = resolveAdditionalWritableRoots([...(policy.additionalWritableRoots ?? []), ...granted])
    return additionalWritableRoots === undefined ? policy : { ...policy, additionalWritableRoots }
  }

  /** The environment plugin owns live grants when mounted. Standalone policies use the owning Workspace. */
  private workspaceSources(session: Session, root: string): readonly string[] {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || session.readonlyView().getState('environment') !== undefined) return []
    const owner = registry.list().find(workspace => workspace.sessionIds.includes(session.id))
    if (owner === undefined || !owner.sourcePaths.includes(session.header.cwd ?? root)) return []
    return owner.sourcePaths.filter(path => path !== root && path !== session.header.cwd)
  }

  private basePolicy(request: SandboxPolicyRequest): SandboxExecutionPolicy {
    const { session } = request
    const parentMode = request.parent === undefined ? undefined : this.executionModeOverrides.get(request.parent)
    const mode = request.mode ?? parentMode ?? (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode
    const workspaceRoot = this.sessionWorkspaceRoot(session)
    const registrations = session === undefined ? undefined : this.writableRootRegistrations.get(session)
    const sources = session !== undefined && mode === 'workspace-write' ? this.workspaceSources(session, workspaceRoot) : []
    const additionalWritableRoots = resolveAdditionalWritableRoots([
      ...(this.additionalWritableRoots ?? []), ...sources, ...(registrations?.values() ?? []),
    ])
    return {
      mode,
      workspaceRoot,
      ...additionalWritableRoots === undefined ? {} : { additionalWritableRoots },
      ...session === undefined ? {} : { sessionId: session.id },
    }
  }

  /**
   * Record pending directory defaults before the Agent is published.
   * @param session - the fresh Session from Agent setup.
   * @param roots - complete directory selection to record.
   * @throws if this Session already has a selection or has started a turn.
   */
  initializeRequestedRoots(session: Session, roots: readonly SessionRootRequest[]): void {
    const state = this.requestedRootsProjectionHandle.stateOf(session)
    if (state.roots !== null) throw new RootApprovalError('sandbox-policy: Session directory requests are already captured')
    if (state.started) throw new RootApprovalError('sandbox-policy: cannot capture directory defaults after a turn has started')
    session.append('sandbox/roots-requested', { roots: requestedRootsSchema.parse(roots) })
  }

  /**
   * Read pending selections without touching the filesystem.
   * @param session - Session with prepared projection state.
   * @returns the detached selection, or null if none has been recorded.
   */
  requestedRootsOf(session: Session): readonly SessionRootRequest[] | null {
    return this.requestedRootsProjectionHandle.stateOf(session).roots
  }

  /**
   * Read directory selections approved in this process for the exact Session.
   * @param session - the active Session instance.
   * @returns approved selections, or an empty list when no current grant exists.
   */
  confirmedRootsOf(session: Session): readonly SessionRootRequest[] {
    return this.rootApprovals.confirmedFor(this.ctx, session)
  }

  /**
   * Report directory selections and active grants to the authenticated owner.
   * @param agent - the exact active Agent.
   * @returns current selection, effective roots, and backend support.
   */
  directoryState(agent: Agent): SessionDirectoryState {
    return this.rootApprovals.state(this.ctx, agent)
  }

  /**
   * Replace the pending selection at the supplied revision and revoke its live grant.
   * @param agent - the exact active Agent.
   * @param roots - complete replacement selection.
   * @param revision - the observed revision, or null before a selection exists.
   * @param assertQuiescent - synchronous activity check owned by the caller.
   * @returns updated directory state.
   */
  async replaceRequestedRoots(agent: Agent, roots: readonly SessionRootRequest[], revision: number | null,
    assertQuiescent: () => void): Promise<SessionDirectoryState> {
    const state = await this.rootApprovals.replace(this.ctx, agent, roots, revision, assertQuiescent)
    this.ctx.emit('sandbox/directories-changed', agent.id)
    return state
  }

  /**
   * Prepare a one-use preview for the authenticated owner.
   * @param agent - the exact active Agent.
   * @param assertQuiescent - synchronous activity check repeated at confirmation.
   * @returns the preview for the current Peer and policy revision.
   */
  prepareRootApproval(agent: Agent, assertQuiescent: () => void): Promise<RootApprovalPreview> {
    return this.rootApprovals.prepare(this.ctx, agent, assertQuiescent)
  }

  /**
   * Confirm a matching preview and publish the updated directory state.
   * @param agent - the exact active Agent.
   * @param nonce - the current Peer's one-use preview nonce.
   * @returns the live grant receipt.
   */
  async confirmRootApproval(agent: Agent, nonce: string): Promise<RootApprovalReceipt> {
    const receipt = await this.rootApprovals.confirm(this.ctx, agent, nonce)
    this.ctx.emit('sandbox/directories-changed', agent.id)
    return receipt
  }

  /**
   * Discard the current Peer's matching preview.
   * @param agent - the exact active Agent.
   * @param nonce - the preview to discard.
   */
  cancelRootApproval(agent: Agent, nonce: string): void {
    this.rootApprovals.cancel(this.ctx, agent, nonce)
  }

  /**
   * The workspace-write boundary: the session's directory from the working-directory service; without
   * that service its header directory, else the configured root.
   */
  private sessionWorkspaceRoot(session: Session | undefined): string {
    if (session === undefined) return this.workspaceRoot
    const cwd = this.ctx.get('workingDirectory')?.get(session) ?? session.header.cwd
    if (cwd === undefined) return this.workspaceRoot
    if (!isExecutionWorldPath(cwd)) {
      throw new SandboxInvalidRootError(cwd, 'the Session working directory must be an absolute execution-world path without NUL bytes', 'sandbox workspace root')
    }
    return cwd
  }

  /**
   * Permit writes under one directory in this Session's future workspace-write
   * operations. The calling context owns the effect; disposal removes only this
   * registration. Other grants to the directory remain effective. Existing
   * operations and persistent processes retain their resolved permissions.
   * Grants are runtime-only and must be registered again after resume or fork.
   * On Windows, only harness file tools honor extra grants; process permissions stay unchanged.
   * @param session - exact live Session receiving the grant; other Sessions and agentless calls are unaffected.
   * @param directory - absolute execution-world path; execution rejects missing, non-directory, or symlinked paths.
   * @returns the exact Cordis effect disposer for this registration.
   * @throws when the directory is relative or contains a NUL byte.
   */
  registerWritableRoot(session: Session, directory: string): () => void {
    resolveAdditionalWritableRoots([directory])
    const dispose = this.ctx.effect(() => {
      let registrations = this.writableRootRegistrations.get(session)
      if (registrations === undefined) {
        registrations = new Map()
        this.writableRootRegistrations.set(session, registrations)
      }
      const key = Symbol()
      registrations.set(key, directory)
      return () => {
        registrations.delete(key)
        if (registrations.size === 0) this.writableRootRegistrations.delete(session)
      }
    }, 'sandboxPolicy.registerWritableRoot()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup preserves the exact Cordis effect disposer
    return dispose
  }

  /**
   * Read the session override without applying the deployment default.
   * @param session - session whose log supplies the override.
   * @returns the last logged mode, or `undefined` without one.
   */
  overrideOf(session: Session): SandboxMode | undefined {
    return this.sandboxModeProjectionHandle.stateOf(session) ?? undefined
  }
}

export default SandboxPolicyService
