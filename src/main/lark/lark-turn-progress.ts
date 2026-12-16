// Live turn-activity step tracking, deduplication, and answer work-summary resolution for Lark.
import type { ConnectorTurnActivityStep } from '../../shared/connectors/connector-turn-activity-contract'
import {
  buildStatusCard,
  collapseCardLine,
  type LarkAnswerWorkSummary,
  type LarkCard2,
  type LarkCardStep
} from './lark-progress-cards'
import type { LarkStateStore } from './lark-state-store'

export type LarkTurnActivityState = {
  activityPhases?: string[]
  currentActivity?: string
  planSteps?: ConnectorTurnActivityStep[]
}

const MAX_TRACKED_ACTIVITY_PHASES = 20

/** Records a live activity event on a running turn, deduplicating phases and replacing plan snapshots. */
export function recordLarkTurnActivity(
  state: LarkTurnActivityState,
  event: { text?: string; steps?: readonly ConnectorTurnActivityStep[] }
): void {
  const text = event.text ? collapseCardLine(event.text) : ''
  if (text) {
    state.currentActivity = text
    const phases = (state.activityPhases ??= [])
    if (!phases.includes(text) && phases.length < MAX_TRACKED_ACTIVITY_PHASES) {
      phases.push(text)
    }
  }
  if (event.steps !== undefined) {
    state.planSteps = event.steps.map((step) => ({ ...step }))
  }
}

/** Builds a deduplicated step list combining observed activity phases and plan steps. */
export function buildLarkTurnSteps(
  state: LarkTurnActivityState,
  options: { done: boolean }
): LarkCardStep[] {
  const steps: LarkCardStep[] = []
  const seen = new Set<string>()
  const current = state.currentActivity ? collapseCardLine(state.currentActivity) : ''
  const add = (raw: string, status: LarkCardStep['status']) => {
    const title = collapseCardLine(raw)
    if (!title || seen.has(title)) {
      return
    }
    seen.add(title)
    steps.push({ title, status })
  }
  for (const raw of state.activityPhases ?? []) {
    add(raw, options.done || collapseCardLine(raw) !== current ? 'completed' : 'in_progress')
  }
  for (const step of state.planSteps ?? []) {
    add(
      step.title,
      options.done ? (step.status === 'pending' ? 'pending' : 'completed') : step.status
    )
  }
  return steps
}

function stepsEqual(a: readonly LarkCardStep[] | undefined, b: readonly LarkCardStep[]): boolean {
  return (
    a?.length === b.length &&
    a.every((step, idx) => step.title === b[idx]!.title && step.status === b[idx]!.status)
  )
}

/** Updates persisted progress steps on a pending status card if it has not yet been patched into an answer. */
export function syncPendingStatusCardSteps(
  stateStore: Pick<LarkStateStore, 'listPendingStatusCards' | 'upsertPendingStatusCard'>,
  appId: string,
  messageId: string,
  steps: readonly LarkCardStep[]
): void {
  if (steps.length === 0) {
    return
  }
  const existing = stateStore
    .listPendingStatusCards(appId)
    .find((card) => card.messageId === messageId)
  if (!existing || existing.patchedAnswerDeliveryId || stepsEqual(existing.steps, steps)) {
    return
  }
  stateStore.upsertPendingStatusCard({ ...existing, steps: steps.map((step) => ({ ...step })) })
}

/** Records activity, syncs persisted steps, and returns a status card to PATCH if past throttle. */
export function buildPatchedActivityCard(params: {
  turn: LarkTurnActivityState & { appId: string; statusMessageId?: string; lastPatchedAt: number }
  event: { text?: string; steps?: readonly ConnectorTurnActivityStep[] }
  externalId: string
  stateStore: Pick<LarkStateStore, 'listPendingStatusCards' | 'upsertPendingStatusCard'>
  now: number
  patchThrottleMs: number
  canPatch: boolean
}): LarkCard2 | null {
  const { turn, event, externalId, stateStore, now, patchThrottleMs, canPatch } = params
  recordLarkTurnActivity(turn, event)
  if (!turn.statusMessageId) {
    return null
  }
  syncPendingStatusCardSteps(
    stateStore,
    turn.appId,
    turn.statusMessageId,
    buildLarkTurnSteps(turn, { done: true })
  )
  if (!canPatch || now - turn.lastPatchedAt < patchThrottleMs) {
    return null
  }
  turn.lastPatchedAt = now
  return buildStatusCard({
    statusText: event.text ?? turn.currentActivity ?? 'Working…',
    steps: buildLarkTurnSteps(turn, { done: false }),
    canStop: true,
    stopValue: { action: 'stop', externalId }
  })
}

/** Resolves the folded work summary and footer text for a final answer card. */
export function resolveLarkAnswerPresentation(input: {
  botName: string
  outcome: string
  tookMs?: number
  filledAt: number
  claimed?: { createdAt?: number; steps?: readonly LarkCardStep[] }
}): { footerText: string; workSummary?: LarkAnswerWorkSummary } {
  const steps =
    input.outcome === 'answered' && input.claimed?.steps?.length ? input.claimed.steps : undefined
  if (steps) {
    const derivedMs =
      input.claimed?.createdAt !== undefined && input.filledAt > input.claimed.createdAt
        ? input.filledAt - input.claimed.createdAt
        : undefined
    return { footerText: input.botName, workSummary: { steps, tookMs: input.tookMs ?? derivedMs } }
  }
  const footerText =
    input.outcome === 'answered' && input.tookMs !== undefined
      ? `${input.botName} · Took ${Math.max(1, Math.round(input.tookMs / 1_000))}s`
      : input.botName
  return { footerText }
}
