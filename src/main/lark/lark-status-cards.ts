// Lifecycle helpers for Lark Thinking/Stop status cards across live turns and process restarts.
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { deliverLarkMessage, type ActiveLarkTurnUi } from './lark-bridge-delivery'
import { buildLarkTurnSteps, buildStatusCard, type LarkCardStep } from './lark-cards'
import { larkReplyAccount, parseLarkConversationExternalId } from './lark-message-text'
import type { LarkRestClient } from './lark-rest-client'
import type { LarkStateStore } from './lark-state-store'
import {
  acquireStatusCardUpdate,
  deletePendingStatusCard,
  isStatusCardRecalling,
  isStatusCardUpdating,
  patchLiveStatusCard,
  settleTurnEndStatusCard,
  updateOrRecallStatusCard
} from './lark-status-card-patch'

export {
  deletePendingStatusCard,
  patchLiveStatusCard,
  settleTurnEndStatusCard,
  updateOrRecallStatusCard
}

export type ClaimedLarkStatusCard = {
  messageId: string
  alreadyPatched: boolean
  createdAt?: number
  steps?: LarkCardStep[]
  release: () => void
}

/** Posts a Thinking/Stop card if absent, recalls superseded cards, and persists the active card. */
export async function activateTurnStatusCard(params: {
  turns: Map<string, ActiveLarkTurnUi[]>
  turn: ActiveLarkTurnUi
  externalId: string
  stateStore: LarkStateStore
  client: LarkRestClient
  replyInThreadDisabled: Set<string>
}): Promise<void> {
  const { turns, turn, externalId, stateStore, client, replyInThreadDisabled } = params
  if (!turn.statusMessageId) {
    const card = buildStatusCard({
      statusText: 'Thinking…',
      canStop: true,
      stopValue: { action: 'stop', externalId }
    })
    turn.statusMessageId = (
      await deliverLarkMessage(client, turn, 'interactive', card, { replyInThreadDisabled }).catch(
        () => null
      )
    )?.messageId
  }
  // Recall earlier live status cards only when a replacement card was posted, keeping per-turn FIFO slots.
  const queue = turns.get(externalId) ?? []
  if (turn.statusMessageId) {
    for (const prev of queue) {
      if (prev.statusMessageId && prev.statusMessageId !== turn.statusMessageId) {
        const oldId = prev.statusMessageId
        prev.statusMessageId = undefined
        void deletePendingStatusCard(client, stateStore, turn.appId, oldId)
      }
    }
    for (const persisted of stateStore.listPendingStatusCards(turn.appId, externalId)) {
      if (
        persisted.messageId !== turn.statusMessageId &&
        !persisted.patchedAnswerDeliveryId &&
        !isStatusCardUpdating(stateStore, turn.appId, persisted.messageId)
      ) {
        void deletePendingStatusCard(client, stateStore, turn.appId, persisted.messageId)
      }
    }
    stateStore.upsertPendingStatusCard({
      appId: turn.appId,
      externalId,
      messageId: turn.statusMessageId,
      deliveryIds: turn.deliveryIds,
      createdAt: turn.startedAt
    })
  }
  queue.push(turn)
  turns.set(externalId, queue)
}

export async function releaseTurnSlot(
  turns: Map<string, ActiveLarkTurnUi[]>,
  client: LarkRestClient,
  externalId: string,
  turn: ActiveLarkTurnUi,
  mergeIntoRunning: boolean,
  stateStore?: LarkStateStore
): Promise<void> {
  const queue = turns.get(externalId)
  const idx = queue ? queue.indexOf(turn) : -1
  if (queue && idx !== -1) {
    queue.splice(idx, 1)
  }
  const running = mergeIntoRunning ? queue?.at(-1) : undefined
  if (running) {
    running.deliveryIds.push(...turn.deliveryIds)
    if (turn.statusMessageId) {
      running.statusMessageId = turn.statusMessageId
      running.lastPatchedAt = turn.lastPatchedAt
      const steps = buildLarkTurnSteps(running, { done: true })
      stateStore?.upsertPendingStatusCard({
        appId: running.appId,
        externalId,
        messageId: running.statusMessageId,
        deliveryIds: running.deliveryIds,
        createdAt: running.startedAt,
        ...(steps.length > 0 ? { steps } : {})
      })
    }
    return
  }
  if (queue && queue.length === 0) {
    turns.delete(externalId)
  }
  if (turn.statusMessageId) {
    const cardId = turn.statusMessageId
    turn.statusMessageId = undefined
    await deletePendingStatusCard(client, stateStore, turn.appId, cardId)
  }
}

type CollectedStatusCard = {
  appId: string
  messageId: string
  alreadyPatched: boolean
  createdAt?: number
  steps?: LarkCardStep[]
}

function collectAnsweredTurnCards(
  turns: Map<string, ActiveLarkTurnUi[]>,
  externalId: string,
  deliveryIds: readonly string[],
  stateStore?: LarkStateStore,
  answerDeliveryId?: string
): CollectedStatusCard[] {
  const answered = new Set(deliveryIds)
  const cards: CollectedStatusCard[] = []
  const byId = new Map<string, CollectedStatusCard>()
  const parsed = stateStore ? parseLarkConversationExternalId(externalId) : null
  if (parsed && stateStore) {
    for (const card of stateStore.listPendingStatusCards(parsed.appId, externalId)) {
      if (
        card.deliveryIds.some((id) => answered.has(id)) &&
        (!card.patchedAnswerDeliveryId || card.patchedAnswerDeliveryId === answerDeliveryId)
      ) {
        const entry = {
          appId: card.appId,
          messageId: card.messageId,
          alreadyPatched: Boolean(
            card.patchConfirmed &&
            answerDeliveryId &&
            card.patchedAnswerDeliveryId === answerDeliveryId
          ),
          createdAt: card.createdAt,
          ...(card.steps?.length ? { steps: card.steps } : {})
        }
        byId.set(card.messageId, entry)
        cards.push(entry)
      }
    }
  }
  // Clear in-memory statusMessageId synchronously before any await so live activity or turn-ended won't race it.
  for (const turn of Array.from(turns.get(externalId) ?? [])) {
    const cardId = turn.statusMessageId
    if (cardId && turn.deliveryIds.some((id) => answered.has(id))) {
      turn.statusMessageId = undefined
      const liveSteps = buildLarkTurnSteps(turn, { done: true })
      const existing = byId.get(cardId)
      if (existing) {
        existing.steps = liveSteps.length > 0 ? liveSteps : existing.steps
        continue
      }
      const entry: CollectedStatusCard = {
        appId: turn.appId,
        messageId: cardId,
        alreadyPatched: false,
        createdAt: turn.startedAt,
        ...(liveSteps.length > 0 ? { steps: liveSteps } : {})
      }
      byId.set(cardId, entry)
      cards.push(entry)
    }
  }
  return cards
}

/** Claims the newest status card for an answered turn to update in place, recalling any older duplicates. */
export async function claimAnsweredTurnStatusCard(
  turns: Map<string, ActiveLarkTurnUi[]>,
  client: LarkRestClient,
  externalId: string,
  deliveryIds: readonly string[],
  answerDeliveryId: string,
  stateStore?: LarkStateStore
): Promise<ClaimedLarkStatusCard | undefined> {
  const cards = collectAnsweredTurnCards(
    turns,
    externalId,
    deliveryIds,
    stateStore,
    answerDeliveryId
  ).filter((card) => !stateStore || !isStatusCardRecalling(stateStore, card.appId, card.messageId))
  if (cards.length === 0) {
    return undefined
  }
  const primary = cards.findLast((card) => card.alreadyPatched) ?? cards.at(-1)!
  const release = stateStore
    ? acquireStatusCardUpdate(stateStore, primary.appId, primary.messageId)
    : () => undefined
  for (const stale of cards) {
    if (stale.messageId !== primary.messageId) {
      await deletePendingStatusCard(client, stateStore, stale.appId, stale.messageId)
    }
  }
  return {
    messageId: primary.messageId,
    alreadyPatched: primary.alreadyPatched,
    ...(primary.createdAt !== undefined ? { createdAt: primary.createdAt } : {}),
    ...(primary.steps?.length ? { steps: primary.steps } : {}),
    release
  }
}

/** Recalls only the answered turn's card (in-memory or persisted from before restart): once that turn
 *  has ended, the queue head is the next turn, whose card and Stop button must stay until its own answer arrives. */
export async function recallAnsweredTurnCards(
  turns: Map<string, ActiveLarkTurnUi[]>,
  client: LarkRestClient,
  externalId: string,
  deliveryIds: readonly string[],
  stateStore?: LarkStateStore
): Promise<void> {
  for (const card of collectAnsweredTurnCards(turns, externalId, deliveryIds, stateStore)) {
    await deletePendingStatusCard(client, stateStore, card.appId, card.messageId)
  }
}

export function bindStatusCardDrainerCallbacks(
  turns: Map<string, ActiveLarkTurnUi[]>,
  stateStore: LarkStateStore
) {
  return {
    claimStatusCard: (
      client: LarkRestClient,
      externalId: string,
      deliveryIds: readonly string[],
      answerDeliveryId: string
    ) =>
      claimAnsweredTurnStatusCard(
        turns,
        client,
        externalId,
        deliveryIds,
        answerDeliveryId,
        stateStore
      ),
    recallStatusCard: (
      client: LarkRestClient,
      externalId: string,
      deliveryIds: readonly string[]
    ) => recallAnsweredTurnCards(turns, client, externalId, deliveryIds, stateStore),
    sweepOrphanStatusCards: (
      journal: ConnectorReplyJournal,
      client: LarkRestClient,
      appId: string
    ) => sweepOrphanLarkStatusCards(turns, stateStore, journal, client, appId)
  }
}

/** Closes pre-restart persisted status cards whose deliveries are no longer owed in the reply journal. */
export async function sweepOrphanLarkStatusCards(
  turns: Map<string, ActiveLarkTurnUi[]>,
  stateStore: LarkStateStore,
  journal: ConnectorReplyJournal,
  client: LarkRestClient,
  appId: string
): Promise<void> {
  const persisted = stateStore.listPendingStatusCards(appId)
  if (persisted.length === 0) {
    return
  }
  const liveCardIds = new Set<string>()
  for (const queue of turns.values()) {
    for (const turn of queue) {
      if (turn.appId === appId && turn.statusMessageId) {
        liveCardIds.add(turn.statusMessageId)
      }
    }
  }
  const candidates = persisted.filter(
    (card) =>
      !liveCardIds.has(card.messageId) && !isStatusCardUpdating(stateStore, appId, card.messageId)
  )
  if (candidates.length === 0) {
    return
  }
  const account = larkReplyAccount(appId)
  const rows = await journal.read()
  const owedDeliveries = new Set(
    rows.filter((row) => row.account === account).map((row) => row.deliveryId)
  )
  for (const card of candidates) {
    if (card.deliveryIds.every((id) => !owedDeliveries.has(id))) {
      if (card.patchedAnswerDeliveryId) {
        stateStore.removePendingStatusCard(appId, card.messageId)
      } else {
        await deletePendingStatusCard(client, stateStore, appId, card.messageId)
      }
    }
  }
}
