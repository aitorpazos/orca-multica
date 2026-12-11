// Multica as a source on Orca's Tasks page.
//
// Orca gains plugin task sources through stablyai/orca#26282: a manifest
// `contributes.taskSources` entry, the `tasks:provide` capability, and workers
// that call `orca.tasks.registerSource(id, { list, get })`. Until a released
// Orca includes that PR, `orca.tasks` is absent and this module stays dormant —
// the panel's Board tab shows the same issues meanwhile. When Orca ships it,
// the only wiring left is manifest-side (see docs/PLAN.md, "Tasks page").
import { api, excerpt, isId, parseIssue, rows, type Issue, type Session } from './multica'
import { t } from './i18n'
import { type State } from './protocol'

/** The status tones Orca's Tasks page knows (PR #26282). */
type Tone = 'open' | 'active' | 'blocked' | 'review' | 'done' | 'closed'

/** One list item, shaped like Orca's `pluginTaskItemSchema` (PR #26282). */
export type TaskItem = {
  id: string
  title: string
  status?: { label: string; tone: Tone }
  owner?: string
  labels?: string[]
  updatedAt?: string
  summary?: string
  url?: string
  start?: { workspaceName?: string; agentPrompt?: string }
}

/** The handlers `orca.tasks.registerSource` takes (PR #26282). */
export type TaskSourceHandlers = {
  list(params: { query?: string; filters?: Record<string, string> }, context: unknown): unknown
  get(params: { itemId: string }, context: unknown): unknown
}

/** The slice of the worker API this module needs; real values come from `activate`. */
export type SourceDeps = {
  /** Throws when there is no connection, so a task source never answers offline. */
  need(): Session & { workspaceId: string }
  state: State
  appUrl(): string
  slug(): string
  nameOf(actor: string): string
}

const LIMIT = 100
const PROMPT_MAX = 16 * 1024
const BODY_MAX = 512 * 1024

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s)

/** The status key → the nearest Orca tone; built-ins keep their fine-grained tone. */
export function toneOf(status: string, category: string): Tone {
  if (status === 'in_review') return 'review'
  if (status === 'blocked') return 'blocked'
  if (status === 'done') return 'done'
  if (status === 'cancelled') return 'closed'
  switch (category) {
    case 'unstarted':
      return 'open'
    case 'started':
      return 'active'
    case 'done':
      return 'done'
    case 'closed':
      return 'closed'
    default:
      return 'open'
  }
}

/** The issue's page on the workspace's web app, or '' when it is unknown. */
function webUrl(i: Issue, deps: SourceDeps): string {
  const base = deps.appUrl()
  if (!base || !deps.slug()) return ''
  const url = `${base}/${deps.slug()}/issues/${i.identifier || i.id}`
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? url : ''
  } catch {
    return ''
  }
}

/** One Multica issue as an Orca task item; every field is trimmed to the schema's caps. */
export function toItem(i: Issue, deps: SourceDeps, description = ''): TaskItem {
  const st = deps.state.statuses.find((s) => s.key === i.status)
  const labels = i.labels.slice(0, 16).map((l) => cap(l.name, 64))
  const item: TaskItem = {
    id: i.id,
    title: cap(i.identifier ? `${i.identifier} ${i.title}` : i.title, 512),
    start: { workspaceName: cap((i.identifier || `multica-${i.id.slice(0, 8)}`).toLowerCase(), 128) }
  }
  if (labels.length) item.labels = labels
  if (i.status) item.status = { label: cap(st?.name || t.status[i.status] || i.status, 64), tone: toneOf(i.status, st?.category ?? '') }
  const who = deps.nameOf(i.assignee)
  if (who) item.owner = cap(who, 256)
  if (i.updatedAt) item.updatedAt = new Date(i.updatedAt).toISOString()
  const url = webUrl(i, deps)
  if (url) item.url = url
  const brief = (excerpt(description)?.lines ?? []).join(' ')
  if (brief) item.summary = cap(brief, 1024)
  if (description) item.start.agentPrompt = cap(description, PROMPT_MAX)
  return item
}

/** The filters the source offers; single-select, `any` first, the workspace's own values after. */
export function filtersOf(state: State) {
  const statuses = state.statuses.filter((s) => !s.archived || state.counts[s.key])
  return [
    {
      id: 'status',
      label: t.statusLabel,
      defaultValue: 'all',
      options: [{ value: 'all', label: t.all }, ...statuses.slice(0, 99).map((s) => ({ value: s.key, label: s.name, count: state.counts[s.key] ?? 0 }))]
    },
    {
      id: 'assignee',
      label: t.assignee,
      defaultValue: 'any',
      options: [{ value: 'any', label: t.any }, ...state.options.assignee.slice(0, 99)]
    },
    {
      id: 'label',
      label: t.label,
      defaultValue: 'any',
      options: [{ value: 'any', label: t.any }, ...state.options.label.slice(0, 99)]
    }
  ]
}

/** The `/api/issues` query for one list call: search, then the chosen filter values. */
export function issueListQuery(query: string, filters: Record<string, string>) {
  const one: Record<string, string | number | undefined> = { q: query.trim(), limit: LIMIT, sort: 'updated_at', direction: 'desc' }
  const status = filters.status
  // 'all' means no status filter: the newest issues of every status.
  if (status && status !== 'all') one.status = status
  const who = filters.assignee
  if (who && who !== 'any') {
    if (who === 'none') one.include_no_assignee = 'true'
    else one.assignee_filters = who
  }
  const label = filters.label
  if (label && label !== 'any') one.label_ids = label
  return one
}

/** The list/get handlers, built over the worker's own closures. */
export function taskSourceHandlers(deps: SourceDeps): TaskSourceHandlers {
  return {
    async list({ query = '', filters = {} }) {
      const data = await api(deps.need(), 'GET', '/api/issues', { query: issueListQuery(query, filters) })
      // shortcut: the newest 100 issues; the REST API has no page or cursor to continue from.
      const items = rows(data, 'issues').map((r) => toItem(parseIssue(r), deps, typeof r.description === 'string' ? r.description : ''))
      return { items, filters: filtersOf(deps.state) }
    },
    async get({ itemId }) {
      if (!isId(itemId)) throw new Error(t.badId(String(itemId).slice(0, 40)))
      const raw = await api(deps.need(), 'GET', `/api/issues/${itemId}`)
      const description = typeof raw.description === 'string' ? raw.description : ''
      return { item: toItem(parseIssue(raw), deps, description), bodyMarkdown: cap(description, BODY_MAX) }
    }
  }
}

/**
 * Registers the source with a host that offers `orca.tasks`. Returns whether it
 * did, so tests can check the guard; on a host without the API this is a quiet no-op.
 */
export function registerTaskSource(orca: unknown, deps: SourceDeps): boolean {
  const tasks = (orca as { tasks?: { registerSource?(id: string, handlers: TaskSourceHandlers): unknown } }).tasks
  if (typeof tasks?.registerSource !== 'function') return false
  tasks.registerSource('multica', taskSourceHandlers(deps))
  return true
}
