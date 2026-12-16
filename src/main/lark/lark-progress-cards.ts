// Card JSON 2.0 progress/steps builders and chat-list summary previews.
import { formatNativeChatDuration } from '../../shared/native-chat/transcript/turns/native-chat-duration'

/** Safe margin below Feishu/Lark's 30 KB interactive card limit. */
export const LARK_CARD_MAX_BYTES = 24 * 1024

export type LarkCard2 = {
  schema: '2.0'
  config: {
    wide_screen_mode: true
    update_multi: true
    width_mode?: 'compact' | 'fill'
    summary?: { content: string }
  }
  header?: {
    title: { tag: 'plain_text'; content: string }
    template?: 'blue' | 'wathet' | 'turquoise' | 'green' | 'yellow' | 'orange' | 'red' | 'grey'
  }
  body: { elements: Record<string, unknown>[] }
}

export type LarkCardStep = { title: string; status: 'completed' | 'in_progress' | 'pending' }

export type LarkAnswerWorkSummary = { steps: readonly LarkCardStep[]; tookMs?: number }

const LARK_CARD_SUMMARY_MAX_BYTES = 120
const LARK_STEP_TITLE_MAX_BYTES = 160

export const collapseCardLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

export function escapeCardHtml(text: string): string {
  return text.replace(/[<>&]/g, (c) => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;'))
}

export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf-8')
  if (buf.length <= maxBytes) {
    return text
  }
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${buf.subarray(0, end).toString('utf-8').trimEnd()}…`
}

export function serializedCardByteLength(card: LarkCard2): number {
  return Buffer.byteLength(JSON.stringify(card), 'utf-8')
}

export function makeCard(
  elements: Record<string, unknown>[],
  header?: LarkCard2['header'],
  summary?: string,
  widthMode?: 'compact' | 'fill'
): LarkCard2 {
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
      ...(widthMode ? { width_mode: widthMode } : {}),
      ...(summary ? { summary: { content: summary } } : {})
    },
    ...(header ? { header } : {}),
    body: { elements }
  }
}

export function formatCardSummary(text: string): string {
  const line = collapseCardLine(text)
  return line ? truncateUtf8(line, LARK_CARD_SUMMARY_MAX_BYTES) : ''
}

export function markdownSummaryPreview(markdown: string, fallback?: string): string | undefined {
  const plain = markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/g, '$1')
  return (
    formatCardSummary(plain) || (fallback ? formatCardSummary(fallback) : undefined) || undefined
  )
}

const statusIconToken = (statusText: string): string =>
  statusText.startsWith('Running')
    ? 'code_outlined'
    : statusText.startsWith('Updating the plan')
      ? 'list-check_outlined'
      : 'time_outlined'

function formatStepLine(step: LarkCardStep): string {
  const text = escapeCardHtml(truncateUtf8(collapseCardLine(step.title), LARK_STEP_TITLE_MAX_BYTES))
  return step.status === 'in_progress'
    ? `• **${text}**`
    : step.status === 'pending'
      ? `○ ${text}`
      : `✓ ${text}`
}

export function buildStepsPanel(input: {
  title: string
  steps: readonly LarkCardStep[]
  expanded: boolean
}): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: input.expanded,
    background_color: 'grey',
    padding: '6px 10px',
    border: { color: 'grey', corner_radius: '6px' },
    header: {
      title: { tag: 'plain_text', content: input.title },
      icon: {
        tag: 'standard_icon',
        token: 'down-small-ccm_outlined',
        color: 'grey',
        size: '14px 14px'
      },
      icon_position: 'right',
      icon_expanded_angle: -180
    },
    elements: [{ tag: 'markdown', content: input.steps.map(formatStepLine).join('\n') }]
  }
}

export function formatWorkSummaryTitle(workSummary: LarkAnswerWorkSummary): string {
  const count = workSummary.steps.length
  const stepsLabel = count === 1 ? '1 step' : `${count} steps`
  if (workSummary.tookMs === undefined) {
    return stepsLabel
  }
  return `Worked for ${formatNativeChatDuration(Math.max(1, Math.round(workSummary.tookMs / 1_000)))} · ${stepsLabel}`
}

export function buildStatusCard(input: {
  statusText: string
  steps?: readonly LarkCardStep[]
  canStop?: boolean
  stopValue?: Record<string, string>
}): LarkCard2 {
  const statusText = collapseCardLine(input.statusText) || 'Working…'
  const columns: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      elements: [
        {
          tag: 'div',
          icon: { tag: 'standard_icon', token: statusIconToken(statusText), color: 'blue' },
          text: { tag: 'plain_text', content: statusText }
        }
      ]
    }
  ]
  if (input.canStop && input.stopValue) {
    columns.push({
      tag: 'column',
      width: 'auto',
      vertical_align: 'center',
      elements: [
        {
          tag: 'button',
          type: 'default',
          size: 'tiny',
          icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
          text: { tag: 'plain_text', content: 'Stop' },
          behaviors: [{ type: 'callback', value: input.stopValue }]
        }
      ]
    })
  }
  const statusRow: Record<string, unknown> = {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns
  }
  const summary = formatCardSummary(statusText)
  const steps = input.steps?.filter((step) => step.title.trim().length > 0) ?? []
  const make = (visibleSteps: readonly LarkCardStep[]): LarkCard2 => {
    const elements: Record<string, unknown>[] = [statusRow]
    if (visibleSteps.length > 0) {
      elements.push(
        buildStepsPanel({
          title: `Steps (${visibleSteps.length})`,
          steps: visibleSteps,
          expanded: true
        })
      )
    }
    return makeCard(elements, undefined, summary, 'compact')
  }
  let card = make(steps)
  let keep = steps.length
  while (keep > 0 && serializedCardByteLength(card) > LARK_CARD_MAX_BYTES) {
    keep = Math.floor(keep / 2)
    card = make(keep > 0 ? steps.slice(-keep) : [])
  }
  return card
}
