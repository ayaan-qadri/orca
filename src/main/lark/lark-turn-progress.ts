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
  activityPhaseTotal?: number
  currentActivity?: string
  planSteps?: ConnectorTurnActivityStep[]
}

const MAX_TRACKED_ACTIVITY_PHASES = 20

/** Records a live activity event on a running turn, keeping the newest 20 phases and total count. */
export function recordLarkTurnActivity(
  state: LarkTurnActivityState,
  event: { text?: string; steps?: readonly ConnectorTurnActivityStep[] }
): void {
  const text = event.text ? collapseCardLine(event.text) : ''
  if (text) {
    state.currentActivity = text
    const phases = (state.activityPhases ??= [])
    const existingIdx = phases.indexOf(text)
    if (existingIdx !== -1) {
      if (existingIdx !== phases.length - 1) {
        phases.splice(existingIdx, 1)
        phases.push(text)
      }
    } else {
      const prevTotal = state.activityPhaseTotal ?? phases.length
      phases.push(text)
      if (phases.length > MAX_TRACKED_ACTIVITY_PHASES) {
        phases.shift()
      }
      state.activityPhaseTotal = prevTotal + 1
    }
  }
  if (event.steps !== undefined) {
    state.planSteps = event.steps.map((step) => ({ ...step }))
  }
}

/** Total distinct steps observed this turn, including oldest activity phases trimmed past the 20-step window. */
export function countLarkTurnSteps(
  state: LarkTurnActivityState,
  steps: readonly LarkCardStep[]
): number {
  const kept = state.activityPhases?.length ?? 0
  const evicted = Math.max(0, (state.activityPhaseTotal ?? kept) - kept)
  return steps.length + evicted
}

/** Snapshot of completed steps and overflow count for pending-card storage or direct turn-end settlement. */
export function doneLarkTurnStepFields(state: LarkTurnActivityState): {
  steps?: LarkCardStep[]
  stepCount?: number
} {
  const steps = buildLarkTurnSteps(state, { done: true })
  if (steps.length === 0) {
    return {}
  }
  const total = countLarkTurnSteps(state, steps)
  return { steps, ...(total > steps.length ? { stepCount: total } : {}) }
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
  steps: readonly LarkCardStep[],
  stepCount?: number
): void {
  if (steps.length === 0) {
    return
  }
  const existing = stateStore
    .listPendingStatusCards(appId)
    .find((card) => card.messageId === messageId)
  const persistedCount = stepCount !== undefined && stepCount > steps.length ? stepCount : undefined
  if (
    !existing ||
    existing.patchedAnswerDeliveryId ||
    (stepsEqual(existing.steps, steps) && existing.stepCount === persistedCount)
  ) {
    return
  }
  const { stepCount: _oldCount, ...base } = existing
  stateStore.upsertPendingStatusCard({
    ...base,
    steps: steps.map((step) => ({ ...step })),
    ...(persistedCount !== undefined ? { stepCount: persistedCount } : {})
  })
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
  const doneSteps = buildLarkTurnSteps(turn, { done: true })
  const totalSteps = countLarkTurnSteps(turn, doneSteps)
  syncPendingStatusCardSteps(stateStore, turn.appId, turn.statusMessageId, doneSteps, totalSteps)
  if (!canPatch || now - turn.lastPatchedAt < patchThrottleMs) {
    return null
  }
  turn.lastPatchedAt = now
  const liveSteps = buildLarkTurnSteps(turn, { done: false })
  return buildStatusCard({
    statusText: event.text ?? turn.currentActivity ?? 'Working…',
    steps: liveSteps,
    totalSteps: countLarkTurnSteps(turn, liveSteps),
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
  claimed?: { createdAt?: number; steps?: readonly LarkCardStep[]; stepCount?: number }
}): { footerText: string; workSummary?: LarkAnswerWorkSummary } {
  const steps =
    input.outcome === 'answered' && input.claimed?.steps?.length ? input.claimed.steps : undefined
  if (steps) {
    const derivedMs =
      input.claimed?.createdAt !== undefined && input.filledAt > input.claimed.createdAt
        ? input.filledAt - input.claimed.createdAt
        : undefined
    return {
      footerText: input.botName,
      workSummary: {
        steps,
        ...(input.claimed?.stepCount !== undefined ? { totalSteps: input.claimed.stepCount } : {}),
        tookMs: input.tookMs ?? derivedMs
      }
    }
  }
  const footerText =
    input.outcome === 'answered' && input.tookMs !== undefined
      ? `${input.botName} · Took ${Math.max(1, Math.round(input.tookMs / 1_000))}s`
      : input.botName
  return { footerText }
}
