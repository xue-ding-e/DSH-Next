/**
 * Registers one composer for generic questions and plan decisions. Both presentations read the same
 * pending request and use the same answer channel.
 * @see [The plan-review card](../../README.md#the-plan-review-card)
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PendingInteractionPublisher } from '@deepseek-ai/dsh-client-ui-session/client'
import type { TypertClientEventListener } from '@deepseek-ai/dsh-typert-protocol'
import type { AskUserQuestionItem, PendingUserQuestion, QuestionTimeoutId, UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { UserQuestionPanels, UserQuestionRecord } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createWaterfallRequest, PendingQuestion, type QuestionRpcChannel } from './contract/slots.ts'
import { createQuestionDraftStore } from './draft-store.ts'
import { QuestionComposer } from './QuestionComposer.tsx'
import { answeredQuestionDefinition, questionReplyDefinition } from './question-reply.ts'
import { QuestionReplyView } from './QuestionReplyView.tsx'
import { QuestionNotification, type QuestionNotificationErrorState } from './QuestionNotification.tsx'
import { QuestionNotificationSetting } from './QuestionNotificationSetting.tsx'
import { NativeQuestionNotifications } from './native-notifications.ts'
import type { DesktopQuestionNotifications } from '../desktop-notifications.ts'
import { en, ja, es, fr, de, ru, pt, zh, type QuestionKey } from './locales.ts'

export type {
  PendingQuestion, PlanReview, QuestionAnswer, QuestionComposerProps, QuestionWait,
} from './contract/slots.ts'
export type { QuestionKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The question composer's copy. */
    question: QuestionKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'question'
const QUESTION_NOTIFICATION_STORAGE_KEY = 'dsh.ui-user-questions.notifications'

function readQuestionNotificationsEnabled(failed: () => void): boolean {
  if (!('localStorage' in globalThis)) return true
  try {
    return globalThis.localStorage.getItem(QUESTION_NOTIFICATION_STORAGE_KEY) !== 'disabled'
  } catch (_error: unknown) {
    // Private browsing and restricted desktop profiles may deny local storage; the default stays enabled.
    failed()
    return true
  }
}

function writeQuestionNotificationsEnabled(enabled: boolean): boolean {
  try {
    globalThis.localStorage.setItem(QUESTION_NOTIFICATION_STORAGE_KEY, enabled ? 'enabled' : 'disabled')
    return true
  } catch (_error: unknown) {
    // A volatile preference is still useful when the host denies persistent browser storage.
    return false
  }
}

/** Device preferences and delivery errors are owned only by the Desktop document. */
function createDesktopNotificationState() {
  const preferenceError = createSnapshotStore(false)
  const enabled = createSnapshotStore(readQuestionNotificationsEnabled(() => { preferenceError.set(true) }))
  const error = createSnapshotStore<QuestionNotificationErrorState | null>(null)
  let seq = 0
  return {
    preferenceError, enabled, error,
    report: (kind: QuestionNotificationErrorState['kind']): void => { error.set({ kind, seq: ++seq }) },
  }
}

type QuestionListener = TypertClientEventListener<'user-questions/request'>
type ClientQuestionRequest = Parameters<QuestionListener>[0]
type ClientQuestionNext = Parameters<QuestionListener>[1]
type ClientQuestionAnswer = Awaited<ReturnType<QuestionListener>>

/** Required services: Agent scopes, Remote Events, Session UI, Slot registry, conversation nodes, and copy. */
export const inject = ['sessions', 'remote', 'remote:userQuestions', 'uiSession', 'slots', 'locale', 'uiConversation', 'uiWorkspace']

/** One card and the composer seat it moves in and out of. */
interface QuestionCard {
  readonly pending: PendingQuestion
  /** Withdraw the panel from the composer seat; the request and its countdown stand. */
  readonly hide: () => void
  /** Publish the panel last, so it wins the seat against any other pending question. */
  readonly reveal: () => void
  /** Drop the card for good: the projection no longer lists its call. */
  readonly remove: () => void
  /** Track forwarded requests through claim opening and waterfall settlement. */
  readonly trackRequest: (completion: Promise<void>) => () => void
  /** Whether the forwarded request is still opening or waiting for settlement. */
  readonly hasRequest: () => boolean
}

/**
 * Cards published to the Session pending-interaction registry, keyed by
 * `PendingQuestion.key`. A tool-call-keyed card is shared by the forwarded
 * waterfall and the Session projection.
 *
 * A card outlives its seat. Closing the panel only unpublishes it, which keeps
 * the request answerable from its tool call row, so this registry — not the
 * pending-interaction registry — decides when a request is over.
 */
class QuestionCards {
  readonly #cards = new Map<string, QuestionCard>()

  constructor(
    private readonly publish: PendingInteractionPublisher<PendingQuestion>,
    private readonly notify: (pending: PendingQuestion) => void,
    private readonly clearNotification: (key: string) => void,
  ) {}

  byCallId(sessionId: SessionId, callId: string): QuestionCard | undefined {
    return this.#cards.get(PendingQuestion.keyOf(sessionId, callId))
  }

  /** Observable state for one card while the registry owns it. */
  source(key: string): PendingQuestion | undefined {
    return this.#cards.get(key)?.pending
  }

  values(): readonly QuestionCard[] {
    return [...this.#cards.values()]
  }

  /** Keys of every card registered for one Session. */
  keysFor(sessionId: SessionId): readonly string[] {
    return this.values().filter(card => card.pending.sessionId === sessionId).map(card => card.pending.key)
  }

  /**
   * Return the card of a tool call, creating and publishing it when absent.
   * A request without a call id always gets a fresh card.
   */
  ensure(sessionId: SessionId, questions: readonly AskUserQuestionItem[], callId: ToolCallId | undefined): QuestionCard {
    if (callId !== undefined) {
      const existing = this.byCallId(sessionId, callId)
      if (existing !== undefined) return existing
    }
    return this.#create(new PendingQuestion(sessionId, questions, callId, () => this.keysFor(sessionId)), true)
  }

  /** Publish one carrier into the composer seat and register the card that owns it. */
  #create(pending: PendingQuestion, announce: boolean): QuestionCard {
    const requests = new Set<Promise<void>>()
    const delegate = async (): Promise<void> => {
      pending.delegate()
      await Promise.all(requests)
    }
    // Republishing is how a revealed card reaches the seat: the registry keeps
    // the last entry of equal precedence, and it rejects a duplicate key.
    let unpublish: (() => void) | undefined = this.publish(pending, delegate)
    const card: QuestionCard = {
      pending,
      hide: () => {
        unpublish?.()
        unpublish = undefined
      },
      reveal: () => {
        unpublish?.()
        unpublish = this.publish(pending, delegate)
      },
      remove: () => {
        /* v8 ignore next -- a card leaves the registry once; no caller holds a card the registry already replaced. */
        if (this.#cards.get(pending.key) !== card) return
        this.#cards.delete(pending.key)
        this.clearNotification(pending.key)
        pending.close()
        unpublish?.()
        unpublish = undefined
      },
      trackRequest: (completion) => {
        requests.add(completion)
        return () => { requests.delete(completion) }
      },
      hasRequest: () => requests.size > 0,
    }
    // A review card has no request left to park: closing it drops the card, and
    // the tool call row builds another one from the same transcript record.
    pending.attachSeat({ hide: pending.review === undefined ? card.hide : card.remove })
    this.#cards.set(pending.key, card)
    if (announce) this.notify(pending)
    return card
  }

  /** Reveal a pending question from the frame-wide notification. */
  revealKey(key: string): boolean {
    const card = this.#cards.get(key)
    if (card === undefined) return false
    card.reveal()
    return true
  }

  /**
   * Show the panel of one answerable tool call.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose panel to show, as its
   * transcript row spells it.
   * @returns whether a card for that call is still answerable.
   */
  reveal(sessionId: SessionId, callId: string): boolean {
    const card = this.byCallId(sessionId, callId)
    if (card === undefined) return false
    card.reveal()
    return true
  }

  /**
   * Show one settled tool call's recorded answers as a read-only card. A call
   * that somehow still holds a card is shown as it stands, so a live request is
   * never replaced by a stale copy of itself.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose record to show, as its
   * transcript row spells it.
   * @param record - the call's questions and recorded answers.
   * @returns true; a record always produces a card.
   */
  review(sessionId: SessionId, callId: string, record: UserQuestionRecord): boolean {
    const card = this.byCallId(sessionId, callId) ?? this.#create(new PendingQuestion(
      sessionId,
      record.questions,
      brandString<ToolCallId>(callId),
      () => this.keysFor(sessionId),
      record.answers,
    ), false)
    card.reveal()
    return true
  }

  /**
   * Hand every live waterfall back at plugin teardown. The pending-interaction
   * registry only drains what it currently holds, and a hidden card is not in
   * it, so its Host request would wait for its own abort instead.
   */
  dispose(): void {
    for (const card of this.values()) {
      card.pending.delegate()
      card.remove()
    }
  }
}

/** Observe a blocking deadline without claiming the wait or settling the answer locally. */
async function watchTimeout(ctx: ClientContext, pending: PendingQuestion, id: QuestionTimeoutId, signal: AbortSignal): Promise<void> {
  const { sessionId } = pending
  let holding = false
  const release = (): void => { holding = false }
  // Set once the stream has failed and can no longer broadcast a hold.
  let confirmHold: (() => void) | undefined
  const hold = (): void => {
    if (holding || signal.aborted) return
    holding = true
    // The stream confirms a hold while it lives. A failed RPC leaves the next gesture free to retry.
    void ctx.remote.userQuestions.holdTimeout(sessionId, id).then((result) => {
      release()
      if (result.ok && result.value) confirmHold?.()
    }, release)
  }

  const visible = (): boolean => (ctx.sessions.list.getSnapshot().byId[sessionId]?.retainedBy.mainView ?? 0) > 0
  let wasVisible = visible()
  const unsubscribe = ctx.sessions.list.subscribe(() => {
    const active = visible()
    if (active && !wasVisible) hold()
    wasVisible = active
  })

  let timer: ReturnType<typeof setInterval> | undefined
  try {
    for await (const frame of ctx.remote.userQuestions.watchTimeout(sessionId, id, signal)) {
      if ('held' in frame || signal.aborted) return
      const deadline = Date.now() + frame.remainingMs
      const tick = (): void => {
        const remainingMs = Math.max(0, deadline - Date.now())
        if (remainingMs === 0) clearInterval(timer)
        pending.setAutoReject({ remainingMs, hold })
      }
      clearInterval(timer)
      timer = setInterval(tick, 1000)
      tick()
    }
  } catch (error) {
    if (signal.aborted) return
    ctx.logger.warn('question countdown stream failed: %s', error)
    // An observed deadline never moves, so the countdown and its hold stay valid without the stream.
    const ended = Promise.withResolvers<void>()
    confirmHold = ended.resolve
    signal.addEventListener('abort', () => { ended.resolve() }, { once: true })
    await ended.promise
  } finally {
    clearInterval(timer)
    unsubscribe()
    pending.setAutoReject(undefined)
  }
}

/** Present one forwarded request through its card until the waterfall settles. */
async function answerQuestion(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientQuestionRequest,
  next: ClientQuestionNext,
  cards: QuestionCards,
): Promise<ClientQuestionAnswer> {
  const sessionId = ctx.sessions.scopeOf(owner)
  if (sessionId === undefined) return next()
  const callId = request.wait?.callId
  const card = cards.ensure(sessionId, request.questions, callId)
  const claimLifetime = new AbortController()
  const claimSignal = request.signal === undefined ? claimLifetime.signal
    : AbortSignal.any([claimLifetime.signal, request.signal])
  let claim: ReturnType<typeof ctx.remote.userQuestions.attachWait> | undefined
  let claimEnded: Promise<never> | undefined
  let delegateRequest: (() => void) | undefined
  const releaseClaim = request.wait?.timed === true && callId !== undefined
    ? ctx.effect(() => {
      claim = ctx.remote.userQuestions.attachWait(sessionId, callId, claimSignal)
      return async () => {
        delegateRequest?.()
        claimLifetime.abort()
        claim?.dispose()
        if (claimEnded !== undefined) await Promise.allSettled([claimEnded])
      }
    }, 'ui-user-questions: foreground claim')
    : undefined
  const observation = request.timeout === undefined ? undefined : watchTimeout(ctx, card.pending, request.timeout.id, claimSignal)
  const completed = Promise.withResolvers<void>()
  const finishRequest = card.trackRequest(completed.promise)
  try {
    const iterator = claim?.[Symbol.asyncIterator]()
    const opening = iterator === undefined ? undefined : await iterator.next()
    if (opening?.done === true) return await next()
    const waterfall = createWaterfallRequest(
      opening === undefined ? undefined : Date.now() + opening.value.remainingMs,
      claimSignal,
      (channel, withdrawn) => { card.pending.detachWaterfall(channel, withdrawn) },
    )
    // Cancellation may win between the first claim frame and this continuation.
    // The request has already settled, so its channel must never reach the card.
    if (claimSignal.aborted) return await waterfall.result
    delegateRequest = () => { waterfall.channel.delegate() }
    card.pending.attachWaterfall(waterfall.channel)
    if (iterator !== undefined) {
      claimEnded = (async () => {
        await iterator.next()
        // The Host stopped waiting before this Client settled the request.
        card.pending.detachWaterfall(waterfall.channel, true)
        throw new Error('the foreground question wait ended')
      })()
    }
    try {
      return await (claimEnded === undefined ? waterfall.result : Promise.race([waterfall.result, claimEnded]))
    } catch (error) {
      if (waterfall.isDelegation(error)) {
        if (observation !== undefined) claimLifetime.abort()
        await releaseClaim?.()
        return await next()
      }
      throw error
    }
  } finally {
    if (releaseClaim === undefined) {
      claimLifetime.abort()
      if (observation !== undefined) await observation
    } else if (claimEnded === undefined) await releaseClaim()
    else {
      // The Host closes the claim after accepting the waterfall outcome.
      // A local return precedes transmission and cannot release that claim.
      void Promise.allSettled([claimEnded]).then(() => { void releaseClaim() })
    }
    // A blocking request without a call id is not in the projection; its card ends with its waterfall.
    if (callId === undefined) card.remove()
    completed.resolve()
    finishRequest()
  }
}

/**
 * Mirror answerable calls onto cards. A submitted reply in the durable Inbox
 * removes the editable card until the reply is admitted or discarded.
 */
function publishContinuedQuestions(ctx: ClientContext, cards: QuestionCards): () => void {
  const sessions = ctx.sessions
  const stopProjections = new Map<SessionId, () => void>()

  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  const rpcFor = (sessionId: SessionId, callId: ToolCallId): QuestionRpcChannel => ({
    answer: async answer => unwrap(await ctx.remote.userQuestions.answer(sessionId, callId, answer)),
  })

  const reconcile = (): void => {
    const snapshot = sessions.list.getSnapshot()
    const bound = new Map(Object.values(snapshot.byId).flatMap((summary) => {
      const binding = sessions.binding(summary.id)
      return binding === undefined ? [] : [[summary.id, binding] as const]
    }))
    for (const [sessionId, stop] of stopProjections) {
      if (bound.has(sessionId)) continue
      stop()
      stopProjections.delete(sessionId)
    }
    for (const [sessionId, binding] of bound) {
      if (stopProjections.has(sessionId)) continue
      const stopQuestions = binding.session.projections.faceOf('userQuestions').subscribe(reconcile)
      const stopInbox = binding.session.projections.faceOf('inbox').subscribe(reconcile)
      stopProjections.set(sessionId, () => { stopQuestions(); stopInbox() })
    }
    const rows = new Map<string, { sessionId: SessionId; row: PendingUserQuestion }>()
    for (const [sessionId, binding] of bound) {
      const projected = binding.session.projections.faceOf('userQuestions').getSnapshot() as
        UserQuestionProjectionView | undefined
      const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxWireState | undefined
      const queued = new Set<string>()
      for (const message of [...(inbox?.['next-step'] ?? []), ...(inbox?.['next-turn'] ?? [])]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const source = message.source
        if (typeof source !== 'object' || source === null || Array.isArray(source)) continue
        if (source.kind === 'user-question-reply' && typeof source.callId === 'string') queued.add(source.callId)
      }
      for (const row of projected?.active ?? []) {
        if (row.state === 'continued' && queued.has(row.callId)) continue
        rows.set(PendingQuestion.keyOf(sessionId, row.callId), { sessionId, row })
      }
    }
    for (const { sessionId, row } of rows.values()) {
      if (row.state === 'continued') {
        const card = cards.ensure(sessionId, row.questions, row.callId)
        card.pending.attachRpc(rpcFor(sessionId, row.callId))
        card.pending.setState('continued')
        continue
      }
      cards.byCallId(sessionId, row.callId)?.pending.setState('open')
    }
    for (const card of cards.values()) {
      // A review card's call already settled, so the projection no longer lists it as answerable.
      if (card.pending.callId === undefined
        || card.pending.review !== undefined
        || rows.has(card.pending.key)
        || card.hasRequest()
        || card.pending.hasWaterfall()) continue
      card.remove()
    }
  }

  reconcile()
  const stopList = sessions.list.subscribe(reconcile)
  return () => {
    stopList()
    for (const stop of stopProjections.values()) stop()
    stopProjections.clear()
  }
}

/**
 * Client plugin body: register the `question` dictionaries, the question
 * composer into the composer chain, and the late-reply conversation node.
 * Zero business face — data and verbs live on the matched carrier; t rides
 * the standard locale seat.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-user-questions: dictionaries')
  const t = ctx.locale.bind(NS)
  const desktop = typeof window === 'undefined' ? undefined
    : (window as Window & { dshDesktop?: { questionNotifications?: DesktopQuestionNotifications } }).dshDesktop
  const notifications = desktop === undefined ? undefined : createDesktopNotificationState()
  let native: NativeQuestionNotifications | undefined
  const announceQuestion = (pending: PendingQuestion): void => {
    if (notifications === undefined || !notifications.enabled.getSnapshot()) return
    const first = pending.questions[0]
    if (native === undefined) notifications.report('native')
    else native.show(pending.key, first?.header ?? t('notification.title'), first?.question ?? t('notification.body'))
  }
  const questionDraftStore = createQuestionDraftStore()
  const registerPendingInteraction = ctx.uiSession.registerPendingInteraction<PendingQuestion>(
    pending => pending.kind === 'plan-review' ? 2 : 1,
  )
  const cards = new QuestionCards(
    registerPendingInteraction,
    announceQuestion,
    (key) => { native?.close(key) },
  )
  const openQuestion = (key: string): void => {
    const pending = cards.source(key)
    if (pending === undefined) return
    try {
      ctx.uiWorkspace.openSession(pending.sessionId)
      cards.revealKey(key)
      native?.close(key)
    } catch (error) {
      console.error('Question notification navigation failed', error)
      notifications?.report('open')
    }
  }
  ctx.effect(() => {
    if (desktop !== undefined && notifications !== undefined) {
      if (desktop.questionNotifications === undefined) notifications.report('native')
      else native = new NativeQuestionNotifications(desktop.questionNotifications, openQuestion, notifications.report)
    }
    return async () => { cards.dispose(); await native?.dispose() }
  }, 'ui-user-questions: cards and native notifications')
  const disposePanels = ctx.reflect.provide('userQuestionPanels', {
    reveal: (sessionId, callId) => cards.reveal(sessionId, callId),
    review: (sessionId, callId, record) => cards.review(sessionId, callId, record),
  } satisfies UserQuestionPanels)
  ctx.effect(() => disposePanels, 'ui-user-questions: answer panels')
  ctx.effect(() => publishContinuedQuestions(ctx, cards), 'ui-user-questions: continued questions')
  ctx.slots.inject('conversation.composer', () => ctx.slots.register(
    {
      name: 'conversation.composer',
      select: ({ pendingInteraction }: ComposerChainProps): PendingQuestion | null =>
        pendingInteraction instanceof PendingQuestion ? pendingInteraction : null,
      locale: NS,
      store: questionDraftStore,
      inject: (sessionId: SessionId) => ({
        keyedHooks: { questionCard: (key: string) => cards.source(key) },
        appendToDraft: (text: string): void => {
          const binding = ctx.sessions.binding(sessionId)
          if (binding === undefined) return
          binding.ctx.get('conversation')?.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
        },
      }),
      children: { 'conversation.plan-review.actions': { kind: 'list', scope: 'session' } },
    },
    QuestionComposer,
  ))
  ctx.uiConversation.events.register(questionReplyDefinition)
  ctx.uiConversation.events.register(answeredQuestionDefinition)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'question-reply',
    locale: NS,
  }, QuestionReplyView))
  if (notifications !== undefined) {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay', id: 'question-notification', locale: NS,
      inject: () => ({
        hooks: { notificationError: notifications.error },
        dismissError: () => { notifications.error.set(null) },
      }),
    }, QuestionNotification))
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'question-notifications', order: 55, locale: NS,
      inject: () => ({
        hooks: { enabled: notifications.enabled, preferenceError: notifications.preferenceError },
        setEnabled: (enabled: boolean): void => {
          notifications.enabled.set(enabled)
          notifications.preferenceError.set(!writeQuestionNotificationsEnabled(enabled))
          if (!enabled) native?.clear()
        },
      }),
    }, QuestionNotificationSetting))
  }
  ctx.remote.$on('user-questions/request', function (request, next) {
    return answerQuestion(ctx, this, request, next, cards)
  })
}
