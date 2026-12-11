// What the panel and the worker say to each other; both files import it.

/** A workspace status: built-in or custom, with its lifecycle category. */
export type StatusInfo = { key: string; name: string; category: string; archived: boolean }

/** The built-in statuses and their categories; `builtIns()` in i18n.ts names them. */
export const BUILT_IN = [
  ['backlog', 'unstarted'],
  ['todo', 'unstarted'],
  ['in_progress', 'started'],
  ['in_review', 'started'],
  ['blocked', 'started'],
  ['done', 'done'],
  ['cancelled', 'closed']
] as const

/** A result in brief (see `head` in multica.ts): an optional state label and up to three lines. */
export type Head = { label: string; lines: string[] }
/** A notification or comment in brief: who, when, and its head. */
export type News = Head & { actor: string; at: number }

/** One row of a tree: an inbox issue, or an issue in a status tab. */
export type TreeNode = {
  key: string
  issueId: string | null
  title: string
  status: string
  unread: boolean
  /** Shown only for context: an ancestor with no notification of its own. */
  dim: boolean
  at: number
  /** The newest notification; null in status tabs and on dim ancestors. */
  news: News | null
  /** Its action: '@' for an unread mention (the panel words it), else a short `==verdict==`, else ''. */
  badge: string
  /** Sub-issues done (done or closed) and in all, when it has any. */
  progress: [done: number, total: number] | null
  unreadCount: number
  latest: number
  children: TreeNode[]
}
export type Section = { title: string; unreadCount: number; latest: number; nodes: TreeNode[] }
export type Listing = { sections: Section[]; total: number; error: string | null }

export type Option = { value: string; label: string }
export type GroupBy = 'parent' | 'project' | 'label'
/** Field → chosen values; empty or missing means no filter on that field. */
export type Filters = Record<string, string[]>
export type IssueQuery = { status: string; text: string; filters: Filters; groupBy: GroupBy }
/** One query for every status at once; `statuses` picks the groups when given. */
export type BoardQuery = { text: string; filters: Filters; statuses?: string[] }

export type ConnState = 'off' | 'connecting' | 'ok' | 'auth' | 'error'
export type State = {
  conn: ConnState
  message: string
  user: string
  workspace: string
  serverUrl: string
  workspaceSetting: string
  /** The realtime channel is up; polling is the fallback. */
  live: boolean
  unread: number
  /** Every status of the workspace, in its order; counts by status key. */
  statuses: StatusInfo[]
  counts: Record<string, number>
  /** Filter options by field. */
  options: Record<string, Option[]>
  canOpenApp: boolean
}

export type Comment = { author: string; at: number; content: string }
export type Detail = {
  id: string
  identifier: string
  title: string
  status: string
  assignee: string
  assigneeName: string
  updatedAt: number
  /** The description's leading result block only. */
  conclusion: Head | null
  children: TreeNode[]
  progress: [done: number, total: number] | null
  /** The newest comment, for when the row carried no notification. */
  news: News | null
  comments: Comment[]
  webUrl: string
}
export type Outcome = { id: string; error: string | null }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: State }
    connect: { input: { serverUrl: string; workspace: string; token?: string }; output: State }
    disconnect: { output: State }
    refresh: { output: State }
    'inbox.get': { output: Listing }
    'issues.query': { input: IssueQuery; output: Listing }
    /** Every status at once, for the board. */
    'board.query': { input: BoardQuery; output: Listing }
    'issue.get': { input: { id: string }; output: Detail }
    /** One item or many: each id gets its own outcome. `assignee` is "type:id" or "" to clear. */
    'issues.update': { input: { ids: string[]; status?: string; assignee?: string }; output: Outcome[] }
    'issues.comment': { input: { ids: string[]; text: string }; output: Outcome[] }
    'inbox.unread': { input: { id: string }; output: { ok: true } }
    /** Orca's UI language, which only panels can read; the worker words its own text in it. */
    'locale.set': { input: { locale: string }; output: { ok: true } }
    'issue.openApp': { input: { id: string }; output: { ok: true } }
    /** Opening an inbox row reads its issue's notifications, as Multica's inbox does. */
    'inbox.read': { input: { id: string }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    state: State
    inbox: Listing
    /** Issues changed on the server: re-read what is on screen. */
    stale: { at: number }
  }
}
