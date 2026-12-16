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
  seenActivityPhases?: Set<string>
  currentActivity?: string
  planSteps?: ConnectorTurnActivityStep[]
}

const MAX_TRACKED_ACTIVITY_PHASES = 20

/** Records a live activity event on a running turn, keeping the newest 20 phases and turn-wide title identity. */
export function recordLarkTurnActivity(
  state: LarkTurnActivityState,
  event: { text?: string; steps?: readonly ConnectorTurnActivityStep[] }
): void {
  const text = event.text ? collapseCardLine(event.text) : ''
  if (text) {
    state.currentActivity = text
    const phases = (state.activityPhases ??= [])
    const seen = (state.seenActivityPhases ??= new Set(phases))
    seen.add(text)
    const existingIdx = phases.indexOf(text)
    if (existingIdx !== -1) {
      if (existingIdx !== phases.length - 1) {
        phases.splice(existingIdx, 1)
        phases.push(text)
      }
    } else {
      phases.push(text)
      if (phases.length > MAX_TRACKED_ACTIVITY_PHASES) {
        phases.shift()
      }
    }
  }
  state.planSteps = event.steps?.length ? event.steps.map((step) => ({ ...step })) : undefined
}

/** Total distinct steps observed this turn without double-counting evicted titles or overlapping plan tasks. */
export function countLarkTurnSteps(
  state: LarkTurnActivityState,
  steps: readonly LarkCardStep[]
): number {
  const allTitles = new Set<string>(state.seenActivityPhases ?? state.activityPhases ?? [])
  for (const step of steps) {
    allTitles.add(step.title)
  }
  return allTitles.size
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

/** Builds a deduplicated step list combining observed activity phases and plan steps (plan status wins on overlap). */
export function buildLarkTurnSteps(
  state: LarkTurnActivityState,
  options: { done: boolean }
): LarkCardStep[] {
  const steps: LarkCardStep[] = []
  const byTitle = new Map<string, LarkCardStep>()
  const current = state.currentActivity ? collapseCardLine(state.currentActivity) : ''
  const upsert = (raw: string, status: LarkCardStep['status'], overwrite: boolean) => {
    const title = collapseCardLine(raw)
    if (!title) {
      return
    }
    const existing = byTitle.get(title)
    if (existing) {
      if (overwrite) {
        existing.status = status
      }
      return
    }
    const entry: LarkCardStep = { title, status }
    byTitle.set(title, entry)
    steps.push(entry)
  }
  for (const raw of state.activityPhases ?? []) {
    upsert(
      raw,
      options.done || collapseCardLine(raw) !== current ? 'completed' : 'in_progress',
      false
    )
  }
  for (const step of state.planSteps ?? []) {
    upsert(
      step.title,
      options.done ? (step.status === 'pending' ? 'pending' : 'completed') : step.status,
      true
    )
  }
  return steps
}

function stepsEqual(a: readonly LarkCardStep[] | undefined, b: readonly LarkCardStep[]): boolean {
  return (
    (a?.length ?? 0) === b.length &&
    b.every((step, idx) => a?.[idx]?.title === step.title && a[idx]?.status === step.status)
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
  const { steps: _oldSteps, stepCount: _oldCount, ...base } = existing
  stateStore.upsertPendingStatusCard({
    ...base,
    ...(steps.length > 0 ? { steps: steps.map((step) => ({ ...step })) } : {}),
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
export function resolveLarkAnswerPresentation(
  botName: string,
  fill: { outcome: string; tookMs?: number; filledAt: number },
  claimed?: { createdAt?: number; steps?: readonly LarkCardStep[]; stepCount?: number }
): { footerText: string; workSummary?: LarkAnswerWorkSummary } {
  const steps = fill.outcome === 'answered' && claimed?.steps?.length ? claimed.steps : undefined
  if (steps) {
    const derivedMs =
      claimed?.createdAt !== undefined && fill.filledAt > claimed.createdAt
        ? fill.filledAt - claimed.createdAt
        : undefined
    return {
      footerText: botName,
      workSummary: {
        steps,
        ...(claimed?.stepCount !== undefined ? { totalSteps: claimed.stepCount } : {}),
        tookMs: fill.tookMs ?? derivedMs
      }
    }
  }
  const footerText =
    fill.outcome === 'answered' && fill.tookMs !== undefined
      ? `${botName} · Took ${Math.max(1, Math.round(fill.tookMs / 1_000))}s`
      : botName
  return { footerText }
}
