// Holds the Multica connection: syncs the inbox (realtime channel first, polling as fallback),
// answers the panel, and keeps the status bar and notifications current.
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import { api, digest, excerpt, head, HttpError, isId, openLive, parseInbox, parseIssue, rows, safeServer, timing, type InboxEvent, type Issue, type Live, type Session, type SocketCtor } from './multica'
import { builtIns, setLocale, t } from './i18n'
import { type BoardQuery, type Detail, type IssueQuery, type Listing, type Option, type Outcome, type Section, type State } from './protocol'
import { registerTaskSource } from './source'
import { buildTree, inboxItems, issueItems } from './tree'

const CLOUD_APP = 'https://multica.ai'
const SNAPSHOT = 'inbox'
const LOCALE = 'locale'
const META_TTL_SEC = 300
/** Parent levels fetched above an inbox issue. */
const MAX_DEPTH = 10
const LIVE_POLL_SEC = 600
/** Realtime events batch for a second, and never wait longer than five in a busy workspace. */
const SOON_SEC = 1
const SOON_MAX_SEC = 5
const INBOX_EVENTS = new Set(['inbox:new', 'inbox:read', 'inbox:unread', 'inbox:archived', 'inbox:unarchived', 'inbox:deleted', 'inbox:snoozed', 'inbox:unsnoozed'])
const ISSUE_EVENTS = new Set(['issue:created', 'issue:updated', 'issue:deleted', 'issue_labels:changed'])

/** What the worker reaches outside Orca; tests replace it. */
export const system = {
  platform: process.platform,
  open: (url: string) => new Promise<void>((done, fail) => void execFile('/usr/bin/open', [url], (e) => (e ? fail(e) : done()))),
  Socket: (globalThis as { WebSocket?: SocketCtor }).WebSocket
}

/** Filter field → the `/api/issues` query it becomes. */
const FILTER_QUERY: Record<string, (values: string[]) => Record<string, string | undefined>> = {
  assignee: (v) => ({ assignee_filters: v.filter((x) => x !== 'none').join(','), include_no_assignee: v.includes('none') ? 'true' : undefined }),
  label: (v) => ({ label_ids: v.join(',') })
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}
const checkId = (id: unknown) => {
  if (!isId(id)) throw new Error(t.badId(String(id).slice(0, 40)))
  return id
}

type Soon = 'inbox' | 'tree' | 'issues' | 'statuses' | 'stale'

let stop = () => {}
export function deactivate(): void {
  stop()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const readConfig = async () => {
    const s = await orca.settings.get()
    const text = (k: string) => (typeof s[k] === 'string' ? (s[k] as string).trim().replace(/\/+$/, '') : '')
    return {
      serverUrl: text('serverUrl') || 'https://api.multica.ai',
      workspace: text('workspace'),
      appUrl: text('appUrl'),
      pollSec: Math.max(20, Number(s.pollIntervalSec) || 60),
      notify: s.notifyInbox !== false
    }
  }
  let cfg = await readConfig()
  // Orca tells panels its language, not workers: the panel passes it on, and it is kept for the
  // status bar and notifications while no panel is open. English until then.
  const saved = await orca.storage.get(LOCALE)
  if (typeof saved === 'string') setLocale(saved)
  let catalog = false
  let token = await orca.secrets.get('token')
  /** The server origin the token was entered for; it is sent nowhere else. */
  let tokenOrigin = await orca.secrets.get('tokenOrigin')
  /** Bumped by every connect and disconnect: work and sockets of an older generation drop out. */
  let gen = 0
  let session: (Session & { workspaceId: string }) | null = null
  let slug = ''
  let appUrl = ''
  let live: Live | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let soonTimer: ReturnType<typeof setTimeout> | undefined
  let soonSince = 0
  let lastSync = 0
  let stopped = false
  const soon = new Set<Soon>()
  const names = new Map<string, string>()
  const projects = new Map<string, string>()
  const issues = new Map<string, Issue>()
  const gone = new Set<string>()
  let issuesAt = 0
  let events: InboxEvent[] | null = null
  /** Unread inbox keys at the last sync; null until the first sync of a connection. */
  let known: Set<string> | null = null
  const state: State = {
    conn: token ? 'connecting' : 'off',
    message: '',
    user: '',
    workspace: '',
    serverUrl: cfg.serverUrl,
    workspaceSetting: cfg.workspace,
    live: false,
    unread: 0,
    statuses: builtIns(),
    counts: {},
    options: { assignee: [], label: [] },
    canOpenApp: system.platform === 'darwin'
  }
  const snap = (await orca.storage.get(SNAPSHOT)) as { listing: Listing; unread: number } | null
  let inbox: Listing = snap?.listing ?? { sections: [], total: 0, error: null }
  state.unread = snap?.unread ?? 0

  const project = (id: string | null) => (id && projects.get(id)) || t.noProject
  const nameOf = (actor: string) => names.get(actor) ?? ''

  const publish = () => {
    orca.panels.post('state', state)
    const bad = state.conn === 'auth' || state.conn === 'error'
    void orca.host.call('statusBar.update', {
      id: 'inbox',
      text: state.conn === 'off' ? t.barOff : t.barInbox(state.unread),
      tone: bad ? 'danger' : 'neutral',
      tooltip: (bad || state.conn === 'off' ? state.message : '') || t.refreshTip
    })
  }
  const teardown = () => {
    gen++
    live?.close()
    live = null
    session = null
    events = null
    state.live = false
    clearTimeout(soonTimer)
    soon.clear()
    soonSince = 0
  }
  const fail = (e: unknown) => {
    const auth = e instanceof HttpError && (e.status === 401 || e.status === 403)
    state.conn = auth ? 'auth' : 'error'
    state.message = (e as Error).message
    if (auth) teardown()
    publish()
  }
  const need = () => {
    if (!session) throw new Error(state.message || t.notConnected)
    return session
  }
  const off = (message: string) => {
    Object.assign(state, { conn: 'off', message })
    publish()
    return false
  }

  /** The latest call wins: an earlier connect still awaiting the server gives up when it resumes. */
  async function connect(): Promise<boolean> {
    teardown()
    const g = gen
    known = null
    if (!token) return off('')
    if (!safeServer(cfg.serverUrl)) return off(t.httpsOnly)
    if (originOf(cfg.serverUrl) !== tokenOrigin) return off(t.serverChanged)
    Object.assign(state, { conn: 'connecting', message: '' })
    publish()
    try {
      const base = { server: cfg.serverUrl, token }
      const me = await api<{ name?: string; email?: string }>(base, 'GET', '/api/me')
      const spaces = rows(await api(base, 'GET', '/api/workspaces'), 'workspaces')
      if (g !== gen) return false
      const want = cfg.workspace.toLowerCase()
      const slugs = spaces.map((w) => String(w.slug))
      const ws = want ? spaces.find((w) => String(w.id).toLowerCase() === want || String(w.slug).toLowerCase() === want) : spaces.length === 1 ? spaces[0] : undefined
      if (!ws) throw new HttpError(400, want ? t.noWorkspace(cfg.workspace, slugs) : t.pickWorkspace(slugs))
      const s = { ...base, workspaceId: String(ws.id) }
      // Names, labels and projects only decorate the view: a failure leaves them empty.
      const list = (path: string, key: string, query?: Record<string, string>) =>
        api(s, 'GET', path, { query })
          .then((d) => rows(d, key))
          .catch(() => [] as Record<string, unknown>[])
      const [members, agents, labels, projs, conf] = await Promise.all([
        list(`/api/workspaces/${s.workspaceId}/members`, 'members'),
        list('/api/agents', 'agents'),
        list('/api/labels', 'labels'),
        list('/api/projects', 'projects', { include_archived: 'true' }),
        api<{ daemon_app_url?: string; daemon_setup_target?: string }>(s, 'GET', '/api/config').catch(() => ({}) as Record<string, string>),
        loadStatuses(s)
      ])
      if (g !== gen) return false
      names.clear()
      for (const m of members) names.set(`member:${m.user_id}`, String(m.name || m.email))
      for (const a of agents) names.set(`agent:${a.id}`, String(a.name))
      for (const p of projs) projects.set(String(p.id), String(p.title || p.name))
      const people: Option[] = [...names].map(([value, label]) => ({ value, label }))
      state.options = {
        assignee: [{ value: 'none', label: t.unassigned }, ...people],
        label: labels.map((l) => ({ value: String(l.id), label: String(l.name) }))
      }
      appUrl = (cfg.appUrl || conf.daemon_app_url || (conf.daemon_setup_target === 'cloud' ? CLOUD_APP : '')).replace(/\/+$/, '')
      slug = String(ws.slug || ws.id)
      session = s
      Object.assign(state, { conn: 'ok', message: '', user: String(me.name || me.email || ''), workspace: slug })
      let acks = 0
      live = openLive(
        s,
        (type, payload) => g === gen && onLive(type, payload),
        (up) => {
          if (g !== gen) return
          state.live = up
          publish()
          schedule()
          // A reconnect may have missed events: catch up.
          if (up && acks++) for (const k of ['inbox', 'issues'] as const) later(k)
        },
        system.Socket
      )
      publish()
      return true
    } catch (e) {
      if (g === gen) fail(e)
      return false
    }
  }

  /** The workspace's statuses, custom ones included; built-ins on a server without the catalog. */
  async function loadStatuses(s: Session) {
    const list = await api(s, 'GET', '/api/issue-statuses', { query: { include_archived: 'true' } })
      .then((d) => rows(d, 'statuses'))
      .catch(() => null)
    catalog = !!list?.length
    state.statuses = list?.length
      ? list.map((r) => ({ key: String(r.key), name: String(r.name || r.key), category: String(r.category), archived: !!r.archived_at }))
      : builtIns()
  }

  function onLive(type: string, payload: Record<string, unknown>) {
    if (INBOX_EVENTS.has(type)) later('inbox')
    else if (ISSUE_EVENTS.has(type)) {
      const id = (payload.issue as { id?: unknown } | undefined)?.id ?? payload.issue_id
      if (typeof id === 'string' && issues.delete(id)) later('tree')
      later('issues')
    } else if (type === 'issue_status:changed') later('statuses')
    else if (type.startsWith('comment:')) later('stale')
  }

  function later(kind: Soon) {
    soon.add(kind)
    soonSince ||= Date.now()
    clearTimeout(soonTimer)
    const wait = Math.min(SOON_SEC * timing.secondMs, soonSince + SOON_MAX_SEC * timing.secondMs - Date.now())
    const g = gen
    soonTimer = setTimeout(() => {
      const what = new Set(soon)
      soon.clear()
      soonSince = 0
      void (async () => {
        try {
          if (what.has('statuses')) await loadStatuses(need())
          if (what.has('inbox') || what.has('tree')) await syncInbox(what.has('inbox'))
          if (what.has('issues') || what.has('statuses')) await syncIssues()
          else if (what.has('stale')) orca.panels.post('stale', { at: Date.now() })
        } catch (e) {
          if (g === gen) fail(e)
        }
      })()
    }, Math.max(0, wait))
  }

  /** Reads the inbox (or reuses the last read), fills in issues and their parents, rebuilds the tree. */
  async function syncInbox(read = true): Promise<void> {
    const s = need()
    const g = gen
    try {
      if (read || !events) events = parseInbox(await api(s, 'GET', '/api/inbox'))
      if (Date.now() - issuesAt > META_TTL_SEC * timing.secondMs) {
        issues.clear()
        gone.clear()
        issuesAt = Date.now()
      }
      const missing = (ids: (string | null | undefined)[]) => [...new Set(ids)].filter((id): id is string => isId(id) && !issues.has(id) && !gone.has(id))
      // The issues behind the notifications, any parent not yet known, a level per round.
      const pending = () => missing([...events!.map((e) => e.issueId), ...[...issues.values()].map((i) => i.parentId)])
      // Bounded: a broken or hostile server cannot chain parents forever.
      for (let ids = pending(), depth = 0; ids.length && depth < MAX_DEPTH; ids = pending(), depth++) {
        for (let i = 0; i < ids.length; i += 100) {
          const page = rows(await api(s, 'GET', '/api/issues', { query: { ids: ids.slice(i, i + 100).join(','), limit: 100 } }), 'issues')
          for (const r of page.map(parseIssue)) issues.set(r.id, r)
        }
        for (const id of ids) if (!issues.has(id)) gone.add(id)
      }
      const progress = await childProgress(s)
      if (g !== gen) return
      const items = inboxItems(events, issues, project, nameOf)
      const unread = items.filter((i) => i.unread)
      if (known && cfg.notify) {
        const fresh = unread.filter((i) => !known!.has(i.key))
        if (fresh.length)
          void orca.host.call('notifications.show', {
            title: t.notifyTitle(fresh.length),
            body: fresh.slice(0, 3).map((i) => i.title).join('\n')
          })
      }
      known = new Set(unread.map((i) => i.key))
      setInbox({ sections: buildTree(items, progress), total: items.filter((i) => !i.dim).length, error: null }, unread.length)
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) throw e
      if (g === gen) setInbox({ ...inbox, error: (e as Error).message }, state.unread)
    }
  }

  /** Sub-issue counts for every parent in the workspace, in one request. */
  async function childProgress(s: Session) {
    const data = await api<{ progress?: { parent_issue_id: string; done: number; total: number }[] }>(s, 'GET', '/api/issues/child-progress')
    return new Map((data.progress ?? []).map((p) => [p.parent_issue_id, [p.done, p.total] as [number, number]]))
  }

  function setInbox(next: Listing, unread: number) {
    let json = JSON.stringify(next)
    // shortcut: posts and storage values are capped at 256 KiB, so a very large inbox loses its
    // notes; page the inbox if that ever bites.
    if (json.length > 200_000) json = JSON.stringify(next, (k, v) => (k === 'news' ? null : v))
    if (json === JSON.stringify(inbox) && unread === state.unread) return
    inbox = JSON.parse(json) as Listing
    state.unread = unread
    void orca.storage.set(SNAPSHOT, { listing: inbox, unread })
    orca.panels.post('inbox', inbox)
    publish()
  }

  /** Counts per status (exact keys: categories would merge statuses), then tells panels to re-read. */
  async function syncIssues(): Promise<void> {
    const s = need()
    const g = gen
    const keys = state.statuses.map((st) => st.key)
    const totals = await Promise.all(keys.map((status) => api<{ total?: number }>(s, 'GET', '/api/issues', { query: { status, limit: 1 } })))
    if (g !== gen) return
    const counts = Object.fromEntries(keys.map((k, i) => [k, totals[i].total ?? 0]))
    if (JSON.stringify(counts) !== JSON.stringify(state.counts)) {
      state.counts = counts
      publish()
    }
    orca.panels.post('stale', { at: Date.now() })
  }

  async function sync(): Promise<void> {
    lastSync = Date.now()
    if (!session && !(await connect())) return
    const g = gen
    try {
      await syncInbox()
      await syncIssues()
      if (g === gen && state.conn !== 'ok') {
        Object.assign(state, { conn: 'ok', message: '' })
        publish()
      }
    } catch (e) {
      if (g === gen) fail(e)
    }
  }

  /** Next poll counts from the last sync, so socket flaps cannot push it back. */
  function schedule() {
    clearTimeout(timer)
    // A refused token is not retried on a timer: a new token, server or a refresh tries again.
    if (!token || stopped || state.conn === 'auth') return
    const every = (state.live ? Math.max(LIVE_POLL_SEC, cfg.pollSec) : cfg.pollSec) * timing.secondMs
    timer = setTimeout(() => void sync().then(schedule), Math.max(0, lastSync + every - Date.now()))
  }

  async function restart(): Promise<void> {
    issues.clear()
    gone.clear()
    session = null
    await sync()
    schedule()
  }

  async function each(ids: string[], write: (s: Session, id: string) => Promise<unknown>): Promise<Outcome[]> {
    const s = need()
    const out: Outcome[] = []
    for (const id of ids) {
      try {
        await write(s, checkId(id))
        out.push({ id, error: null })
      } catch (e) {
        out.push({ id, error: (e as Error).message })
      }
      issues.delete(id)
    }
    await syncInbox(false)
      .then(syncIssues)
      .catch(fail)
    return out
  }

  orca.panels.handle('state.get', () => state)
  orca.panels.handle('inbox.get', () => inbox)
  orca.panels.handle('refresh', async () => {
    await sync()
    schedule()
    return state
  })
  orca.panels.handle('connect', async ({ serverUrl, workspace, token: next }) => {
    const url = serverUrl.trim().replace(/\/+$/, '')
    if (!safeServer(url)) throw new Error(t.httpsOnly)
    cfg = { ...cfg, serverUrl: url, workspace: workspace.trim() }
    Object.assign(state, { serverUrl: cfg.serverUrl, workspaceSetting: cfg.workspace })
    if (next?.trim()) {
      token = next.trim()
      tokenOrigin = originOf(url)
      await orca.secrets.set('token', token)
      await orca.secrets.set('tokenOrigin', tokenOrigin)
    }
    await orca.settings.set('serverUrl', cfg.serverUrl)
    await orca.settings.set('workspace', cfg.workspace)
    await restart()
    return state
  })
  orca.panels.handle('disconnect', async () => {
    teardown()
    clearTimeout(timer)
    token = tokenOrigin = null
    await orca.secrets.delete('token')
    await orca.secrets.delete('tokenOrigin')
    await orca.storage.delete(SNAPSHOT)
    inbox = { sections: [], total: 0, error: null }
    Object.assign(state, { unread: 0, counts: {}, user: '', workspace: '' })
    orca.panels.post('inbox', inbox)
    off('')
    return state
  })
  orca.panels.handle('issues.query', async (q: IssueQuery) => {
    const s = need()
    const query: Record<string, string | number | undefined> = { status: q.status, q: q.text.trim(), limit: 100, sort: 'updated_at', direction: 'desc' }
    for (const [field, values] of Object.entries(q.filters)) if (values.length && FILTER_QUERY[field]) Object.assign(query, FILTER_QUERY[field](values))
    // shortcut: the newest 100 matches only; add paging when a status needs more than search finds.
    const [data, progress] = await Promise.all([api<{ total?: number }>(s, 'GET', '/api/issues', { query }), childProgress(s)])
    const list = rows(data, 'issues').map(parseIssue)
    return { sections: buildTree(issueItems(list, q.groupBy, project), progress), total: data.total ?? list.length, error: null }
  })
  /** The board: the newest issues of every status at once, one group per status in the catalog's order. */
  orca.panels.handle('board.query', async (q: BoardQuery) => {
    const s = need()
    const wanted = q.statuses?.length ? new Set(q.statuses) : null
    const keys = wanted ? [...wanted] : state.statuses.filter((st) => !st.archived || state.counts[st.key]).map((st) => st.key)
    const query = (status: string) => {
      const one: Record<string, string | number | undefined> = { status, q: q.text.trim(), limit: 100, sort: 'updated_at', direction: 'desc' }
      for (const [field, values] of Object.entries(q.filters)) if (values.length && FILTER_QUERY[field]) Object.assign(one, FILTER_QUERY[field](values))
      return one
    }
    let failure: unknown = null
    const pages = await Promise.all(keys.map((status) => api<Record<string, unknown>>(s, 'GET', '/api/issues', { query: query(status) }).catch((e) => ((failure ??= e), null))))
    if (failure && pages.every((p) => !p)) throw failure
    const progress = await childProgress(s)
    const sections: Section[] = []
    let total = 0
    keys.forEach((key, i) => {
      const page = pages[i]
      if (!page) return
      const list = rows(page, 'issues').map(parseIssue)
      if (!list.length) return
      total += page.total ?? list.length
      sections.push({
        title: state.statuses.find((st) => st.key === key)?.name || key,
        // The count the board shows by each title; a group never shows more than 100 issues.
        unreadCount: page.total ?? list.length,
        latest: 0,
        nodes: buildTree(issueItems(list, 'parent', project), progress).flatMap((sec) => sec.nodes)
      })
    })
    return { sections, total, error: failure ? (failure as Error).message : null }
  })
  orca.panels.handle('issue.get', async ({ id }) => {
    const s = need()
    checkId(id)
    const [raw, cs, kids, progress] = await Promise.all([
      api<Record<string, unknown>>(s, 'GET', `/api/issues/${id}`),
      api(s, 'GET', `/api/issues/${id}/comments`),
      api(s, 'GET', `/api/issues/${id}/children`),
      childProgress(s)
    ])
    const i = parseIssue(raw)
    const comments = rows(cs, 'comments')
      .map((c) => ({ author: nameOf(`${c.author_type}:${c.author_id}`), at: Date.parse(String(c.created_at)) || 0, content: String(c.content ?? '') }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 10)
    const newest = comments[0]
    const detail: Detail = {
      id: i.id,
      identifier: i.identifier,
      title: i.title,
      status: i.status,
      assignee: i.assignee,
      assigneeName: nameOf(i.assignee),
      updatedAt: i.updatedAt,
      conclusion: head(String(raw.description ?? '')) ?? excerpt(String(raw.description ?? '')),
      children: buildTree(issueItems(rows(kids, 'issues').map(parseIssue), 'parent', project), progress).flatMap((sec) => sec.nodes),
      progress: progress.get(i.id) ?? null,
      news: newest ? { actor: newest.author, at: newest.at, ...digest(newest.content) } : null,
      comments,
      webUrl: appUrl ? `${appUrl}/${slug}/issues/${i.identifier || i.id}` : ''
    }
    return detail
  })
  orca.panels.handle('issues.update', ({ ids, status, assignee }) => {
    const body: Record<string, unknown> = { suppress_run: true }
    if (status) body.status = status
    if (assignee !== undefined) {
      const [type, id] = assignee ? assignee.split(':') : [null, null]
      Object.assign(body, { assignee_type: type, assignee_id: id })
    }
    return each(ids, (s, id) => api(s, 'PUT', `/api/issues/${id}`, { body }))
  })
  orca.panels.handle('issues.comment', ({ ids, text }) => {
    if (!text.trim()) throw new Error(t.emptyComment)
    return each(ids, (s, id) => api(s, 'POST', `/api/issues/${id}/comments`, { body: { content: text.trim() } }))
  })
  orca.panels.handle('inbox.read', async ({ id }) => {
    const s = need()
    checkId(id)
    const mine = (events ?? []).filter((e) => e.issueId === id && !e.read)
    if (!mine.length) return { ok: true as const }
    // The tree, tab count and status bar change now; the server read follows.
    for (const e of mine) e.read = true
    await syncInbox(false)
    // The web inbox reads one row; the server reads the issue's other unread rows with it.
    const newest = mine.reduce((a, b) => (b.at > a.at ? b : a))
    try {
      await api(s, 'POST', `/api/inbox/${encodeURIComponent(newest.id)}/read`)
    } catch (e) {
      for (const x of mine) x.read = false
      await syncInbox(false)
      throw new Error(t.readFailed((e as Error).message))
    }
    return { ok: true as const }
  })
  orca.panels.handle('locale.set', async ({ locale }) => {
    if (!setLocale(locale)) return { ok: true as const }
    await orca.storage.set(LOCALE, locale)
    if (!catalog) state.statuses = builtIns()
    if (state.options.assignee[0]?.value === 'none') state.options.assignee[0].label = t.unassigned
    publish()
    // Section titles such as "no project" are worded by the worker.
    if (session) await syncInbox(false)
    return { ok: true as const }
  })
  orca.panels.handle('inbox.unread', async ({ id }) => {
    const s = need()
    checkId(id)
    const mine = (events ?? []).filter((e) => e.issueId === id)
    if (!mine.length || mine.some((e) => !e.read)) return { ok: true as const }
    const newest = mine.reduce((a, b) => (b.at > a.at ? b : a))
    await api(s, 'POST', `/api/inbox/${encodeURIComponent(newest.id)}/unread`)
    newest.read = false
    await syncInbox(false)
    return { ok: true as const }
  })
  orca.panels.handle('issue.openApp', async ({ id }) => {
    if (system.platform !== 'darwin') throw new Error(t.macOnly)
    if (!appUrl) throw new Error(t.noAppUrl)
    checkId(id)
    const ident = issues.get(id)?.identifier || parseIssue(await api(need(), 'GET', `/api/issues/${id}`)).identifier || id
    const page = `${appUrl}/${slug}/issues/${ident}`
    // `open` fails when no app takes multica://, as with the app not installed: the same page in the browser.
    await system
      .open(`multica://open/issue?url=${encodeURIComponent(page)}`)
      .catch(() => system.open(page))
      .catch((e) => {
        throw new Error(t.appFailed((e as Error).message))
      })
    return { ok: true as const }
  })
  orca.commands.register('multica-inbox.refresh', async () => {
    await sync()
    schedule()
    return t.commandResult(state.conn === 'ok' ? state.unread : null, state.message)
  })
  // A quiet no-op on Orca builds without plugin task sources (stablyai/orca#26282);
  // when a release ships them, the manifest adds the contribution (docs/PLAN.md).
  registerTaskSource(orca, { need, state, appUrl: () => appUrl, slug: () => slug, nameOf })
  // Only the changed key counts: the connect handler's own writes arrive here one at a time, and
  // reading every setting mid-way would revert the other one and restart over its connect.
  orca.settings.onDidChange(async ({ key }) => {
    const next = await readConfig()
    if (key === 'serverUrl' || key === 'workspace' || key === 'appUrl') {
      if (next[key] === cfg[key]) return
      cfg = { ...cfg, [key]: next[key] }
      Object.assign(state, { serverUrl: cfg.serverUrl, workspaceSetting: cfg.workspace })
      await restart()
    } else {
      cfg = { ...cfg, pollSec: next.pollSec, notify: next.notify }
      schedule()
    }
  })

  stop = () => {
    stopped = true
    clearTimeout(timer)
    teardown()
  }
  publish()
  if (token) void restart()
}
