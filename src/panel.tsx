// The Multica panel: inbox tree, issues by status, issue detail, connect form.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  host,
  IconButton,
  Input,
  List,
  ListItem,
  Markdown,
  plugin,
  Progress,
  read,
  Row,
  Select,
  set,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  Toolbar,
  update,
  env,
  type PanelContext,
  type Tone
} from 'orca'
import { builtIns, setLocale, t } from './i18n'
import type { Detail, Filters, GroupBy, Listing, News, Outcome, Section, State, TreeNode } from './protocol'
import { age, shortName } from './tree'

/** Names come from the server's catalog; built-in keys keep their own tone, custom ones their category's. */
const TONE: Record<string, Tone> = { in_progress: 'warning', in_review: 'accent', blocked: 'danger', done: 'success', cancelled: 'danger' }
const BY_CATEGORY: Record<string, Tone> = { started: 'warning', done: 'success', closed: 'danger' }
function look(key: string): { name: string; tone?: Tone } {
  const st = read(state)?.statuses.find((x) => x.key === key) ?? builtIns().find((x) => x.key === key)
  return { name: st?.name ?? key, tone: TONE[key] ?? BY_CATEGORY[st?.category ?? ''] }
}
const FILTERS = ['assignee', 'label'] as const

export const state = atom<State | null>(null)
export const inbox = atom<Listing | null>(null)
export const listing = atom<Listing | null>(null)
export const board = atom<Listing | null>(null)
export const tab = atom('tab', 'inbox', { persist: 'plugin' })
export const status = atom('status', 'in_review', { persist: 'plugin' })
export const closed = atom<string[]>('closed', [], { persist: 'plugin' })
export const text = atom('text', '', { persist: 'plugin' })
export const filters = atom<Filters>('filters', {}, { persist: 'plugin' })
export const groupBy = atom<GroupBy>('groupBy', 'parent', { persist: 'plugin' })
export const view = atom('inboxView', { project: '' }, { persist: 'plugin' })
const openId = atom<string | null>('openId', null, { persist: 'plugin' })
const openNews = atom<News | null>(null)
const detail = atom<Detail | null>(null)
const settingsOpen = atom(false)
const form = atom<{ serverUrl?: string; workspace?: string; token?: string }>({})
const notice = atom<{ tone: Tone; text: string } | null>(null)
const busy = atom(false)
const selecting = atom(false)
const picked = atom<string[]>([])
const action = atom('status:done')
const batchText = atom('')
const confirming = atom(false)
const outcomes = atom<Outcome[] | null>(null)
const comment = atom('')

const errorText = (e: unknown) => (e as Error).message || String(e)

async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
  set(busy, true)
  try {
    const out = await work()
    set(notice, null)
    return out
  } catch (e) {
    set(notice, { tone: 'danger', text: errorText(e) })
  } finally {
    set(busy, false)
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined
async function loadTab(): Promise<void> {
  if (read(tab) === 'inbox' || read(state)?.conn !== 'ok') return
  try {
    if (read(tab) === 'board') set(board, await plugin.request('board.query', { text: read(text), filters: read(filters) }))
    else set(listing, await plugin.request('issues.query', { status: read(status), text: read(text), filters: read(filters), groupBy: read(groupBy) }))
  } catch (e) {
    const failed = { sections: [], total: 0, error: errorText(e) }
    if (read(tab) === 'board') set(board, failed)
    else set(listing, failed)
  }
}
/** A new query shows other issues, so a batch selection made on the old one is dropped. */
function requery(change: () => void, delayMs = 0): void {
  change()
  set(picked, [])
  set(confirming, false)
  set(outcomes, null)
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => void loadTab(), delayMs)
}

async function openIssue(id: string, news: News | null = null): Promise<void> {
  set(openId, id)
  set(openNews, news)
  set(detail, null)
  set(comment, '')
  await reloadDetail()
}
async function reloadDetail(): Promise<void> {
  const id = read(openId)
  if (!id) return
  try {
    const d = await plugin.request('issue.get', { id })
    if (read(openId) === id) set(detail, d)
  } catch (e) {
    set(notice, { tone: 'danger', text: errorText(e) })
  }
}

/** One write, single issue or batch; failures come back per issue. */
async function write(ids: string[], what: string): Promise<Outcome[] | undefined> {
  const [kind, value] = [what.slice(0, what.indexOf(':')), what.slice(what.indexOf(':') + 1)]
  const out = await run(() =>
    kind === 'comment'
      ? plugin.request('issues.comment', { ids, text: value })
      : plugin.request('issues.update', kind === 'status' ? { ids, status: value } : { ids, assignee: value })
  )
  const failed = out?.filter((o) => o.error) ?? []
  if (failed.length) set(notice, { tone: 'danger', text: t.someFailed(failed.length, String(failed[0].error)) })
  return out
}

export function setup(ctx: PanelContext): void {
  setLocale(env.locale)
  void plugin.request('locale.set', { locale: env.locale }).catch(() => {}) // an older worker keeps its language
  ctx.subscriptions.push(
    plugin.on('state', (s) => {
      const was = read(state)?.conn
      set(state, s)
      if (s.conn === 'ok' && was !== 'ok') {
        void loadTab()
        void reloadDetail()
      }
    }),
    plugin.on('inbox', (l) => set(inbox, l)),
    plugin.on('stale', () => {
      void loadTab()
      void reloadDetail()
    })
  )
  void plugin.request('state.get').then((s) => {
    set(state, s)
    if (s.conn === 'off') set(settingsOpen, true)
    void loadTab()
    // The issue open before a reload comes back once the worker is connected.
    if (s.conn === 'ok') void reloadDetail()
  }, (e) => set(notice, { tone: 'danger', text: errorText(e) }))
  void plugin.request('inbox.get').then((l) => set(inbox, l), () => {}) // the worker posts the inbox when it syncs
}

/** Not started is hollow, so the shape tells it apart where tones are close. */
function Mark({ status: key }: { status: string }) {
  const l = look(key)
  return (
    <Box shrink={false}>
      <Text size="xs" tone={l.tone} muted={!l.tone}>
        {l.tone ? '●' : '○'}
      </Text>
    </Box>
  )
}

const AGE_WIDTH = 48

const names = (nodes: TreeNode[], parent: string) => nodes.map((n) => shortName(n.title, nodes.map((x) => x.title), parent))
const parents = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => (n.children.length ? [n.key, ...parents(n.children)] : []))

function NodeRow({ node, name, depth, now }: { node: TreeNode; name: string; depth: number; now: number }) {
  const shut = read(closed).includes(node.key)
  const toggle = () => update(closed, (c) => (shut ? c.filter((k) => k !== node.key) : [...c, node.key]))
  const id = node.issueId
  return (
    <Stack gap="none">
      <Row gap="xs" align="center">
        {depth ? <Box width={depth * 16} shrink={false} /> : null}
        {node.children.length ? (
          <IconButton icon={shut ? 'expand' : 'collapse'} label={(shut ? t.expand : t.collapse)(name)} variant="ghost" size="xs" onPress={toggle} />
        ) : (
          <Box width={24} shrink={false} />
        )}
        <Box grow>
          {read(selecting) && id ? (
            <Checkbox label={name} checked={read(picked).includes(id)} onChange={(on) => update(picked, (p) => (on ? [...p, id] : p.filter((x) => x !== id)))} />
          ) : (
            <List label={node.title}>
              <ListItem
                onPress={() => {
                  if (!id) return
                  // Only inbox rows are ever unread; the issues tab and sub-issue lists read nothing.
                  if (node.unread) void plugin.request('inbox.read', { id }).catch((e) => set(notice, { tone: 'warning', text: errorText(e) }))
                  void openIssue(id, node.news)
                }}
              >
                <Row gap="xs" align="center">
                  <Mark status={node.status} />
                  <Box grow minWidth={0}>
                    {/* Unread is the weight alone; a folded parent carries its children's. */}
                    <Text truncate weight={node.unread || (shut && node.unreadCount) ? 'semibold' : 'regular'} muted={node.dim}>
                      {name}
                    </Text>
                  </Box>
                  {node.badge ? (
                    <Box shrink={false}>
                      <Text size="xs" muted>
                        {node.badge === '@' ? t.mention : node.badge}
                      </Text>
                    </Box>
                  ) : null}
                  {node.progress ? <Done of={node.progress} /> : null}
                  {/* The name gives way; the age column keeps one width, so what stands before it lines up. */}
                  <Box shrink={false} width={AGE_WIDTH} align="end">
                    {node.at ? (
                      <Text muted size="xs">
                        {age(node.at, now)}
                      </Text>
                    ) : null}
                  </Box>
                </Row>
              </ListItem>
            </List>
          )}
        </Box>
      </Row>
      {shut ? null : names(node.children, name).map((n, i) => <NodeRow key={node.children[i].key} node={node.children[i]} name={n} depth={depth + 1} now={now} />)}
    </Stack>
  )
}

function Tree({ data, empty }: { data: Listing | null; empty: string }) {
  if (!data) return <Skeleton lines={4} label={t.loading} />
  const now = Date.now()
  return (
    <Stack gap="sm">
      {data.error ? <Callout tone="danger">{data.error}</Callout> : null}
      {data.sections.length || data.error ? null : <EmptyState title={empty} icon="check" />}
      {data.sections.map((s: Section) => {
        // A section folds like a parent row; '§' keeps its key apart from the issue ids in `closed`.
        const key = `§${s.title}`
        const shut = !!s.title && read(closed).includes(key)
        return (
          <Stack key={s.title} gap="none">
            {s.title ? (
              <Row gap="xs" align="center">
                <Text weight="semibold" size="sm">
                  {s.title}
                </Text>
                {s.unreadCount ? <Text muted size="xs">{String(s.unreadCount)}</Text> : null}
                <IconButton
                  icon={shut ? 'expand' : 'collapse'}
                  label={(shut ? t.expand : t.collapse)(s.title)}
                  variant="ghost"
                  size="xs"
                  onPress={() => update(closed, (c) => (shut ? c.filter((k) => k !== key) : [...c, key]))}
                />
              </Row>
            ) : null}
            {shut ? null : names(s.nodes, '').map((n, i) => <NodeRow key={s.nodes[i].key} node={s.nodes[i]} name={n} depth={0} now={now} />)}
          </Stack>
        )
      })}
    </Stack>
  )
}

/** Sub-issues done of all, as a bar and n/m. */
function Done({ of: [done, total] }: { of: [number, number] }) {
  return (
    <Box direction="row" gap="xs" align="center" shrink={false}>
      <Box width={32}>
        <Progress label={t.childProgress} labelHidden value={total ? Math.round((done / total) * 100) : 0} />
      </Box>
      <Text muted size="xs">{`${done}/${total}`}</Text>
    </Box>
  )
}

function InboxTab() {
  const data = read(inbox)
  const v = read(view)
  const shown = data && { ...data, sections: data.sections.filter((sec) => !v.project || sec.title === v.project) }
  const folded = read(closed).length > 0
  const filtering = !!v.project
  const projects = [...new Set([...(data?.sections.map((sec) => sec.title) ?? []), v.project].filter(Boolean))]
  return (
    <Stack gap="sm">
      {data && !data.sections.length && !filtering ? null : (
      <Toolbar label={t.inboxFilters} gap="xs">
        <Select
          label={t.project}
          labelHidden
          value={v.project || '*'}
          options={[{ value: '*', label: t.allProjects }, ...projects.map((p) => ({ value: p, label: p }))]}
          onChange={(p) => update(view, (x) => ({ ...x, project: p === '*' ? '' : p }))}
        />
        <Box grow />
        <IconButton
          icon={folded ? 'add' : 'remove'}
          label={folded ? t.expandAll : t.collapseAll}
          variant="ghost"
          size="sm"
          onPress={() => set(closed, folded ? [] : (data?.sections.flatMap((sec) => parents(sec.nodes)) ?? []))}
        />
      </Toolbar>
      )}
      <Tree data={shown} empty={filtering ? t.noMatch : t.inboxEmpty} />
    </Stack>
  )
}

/** The assignee and label filters, shared by the issues tab and the board. */
function FilterRow() {
  const f = read(filters)
  const s = read(state)
  return (
    <Row gap="sm" wrap>
      {FILTERS.map((field) => {
        const name = t[field]
        const chosen = f[field] ?? []
        return (
          <Collapsible key={field} title={chosen.length ? t.chosen(name, chosen.length) : name}>
            <Box maxHeight={200} scroll="y">
              {(s?.options[field] ?? []).map((o) => (
                <Checkbox
                  key={o.value}
                  label={o.label}
                  checked={chosen.includes(o.value)}
                  onChange={(on) => requery(() => update(filters, (all) => ({ ...all, [field]: on ? [...chosen, o.value] : chosen.filter((v) => v !== o.value) })))}
                />
              ))}
            </Box>
          </Collapsible>
        )
      })}
    </Row>
  )
}

/** Every status at once, grouped like Orca's Tasks view. */
function BoardTab() {
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Box grow>
          <Input label={t.search} labelHidden type="search" placeholder={t.searchHint} defaultValue={read(text)} onChange={(v) => requery(() => set(text, v), 300)} />
        </Box>
      </Row>
      <FilterRow />
      <Tree data={read(board)} empty={t.noIssues} />
    </Stack>
  )
}

function IssuesTab({ s }: { s: State }) {
  const data = read(listing)
  const count = (nodes: TreeNode[]): number => nodes.reduce((n, x) => n + 1 + count(x.children), 0)
  const shown = data?.sections.reduce((n, sec) => n + count(sec.nodes), 0) ?? 0
  const statuses = s.statuses.filter((st) => !st.archived || s.counts[st.key])
  return (
    <Stack gap="sm">
      <Select
        label={t.statusLabel}
        labelHidden
        value={read(status)}
        options={statuses.map((st) => ({ value: st.key, label: `${look(st.key).name} ${s.counts[st.key] ?? ''}`.trim() }))}
        onChange={(v) => requery(() => set(status, v))}
      />
      <Row gap="xs" align="center">
        <Box grow>
          <Input label={t.search} labelHidden type="search" placeholder={t.searchHint} defaultValue={read(text)} onChange={(v) => requery(() => set(text, v), 300)} />
        </Box>
        <Select
          label={t.groupBy}
          labelHidden
          value={read(groupBy)}
          options={[
            { value: 'parent', label: t.byParent },
            { value: 'project', label: t.byProject },
            { value: 'label', label: t.byLabel }
          ]}
          onChange={(v) => requery(() => set(groupBy, v as GroupBy))}
        />
        <Button size="sm" variant={read(selecting) ? 'solid' : 'outline'} onPress={() => (set(selecting, !read(selecting)), set(picked, []), set(outcomes, null), set(confirming, false))}>
          {t.batch}
        </Button>
      </Row>
      <FilterRow />
      {read(selecting) ? <BatchBar s={s} /> : null}
      {data && data.total > shown ? <Text muted size="xs">{`${shown} / ${data.total}`}</Text> : null}
      <Tree data={data} empty={t.noIssues} />
    </Stack>
  )
}

function titleOf(id: string): string {
  const find = (nodes: TreeNode[]): string | undefined => nodes.map((node) => (node.key === id ? node.title : find(node.children))).find(Boolean)
  return read(listing)?.sections.map((s) => find(s.nodes)).find(Boolean) ?? id
}

function BatchBar({ s }: { s: State }) {
  const ids = read(picked)
  const what = read(action)
  const label = what === 'comment' ? t.comment : t.setTo(look(what.slice(7)).name)
  const done = read(outcomes)
  if (done) {
    const failed = done.filter((o) => o.error)
    return (
      <Callout tone={failed.length ? 'danger' : 'success'} title={t.results(done.length - failed.length, failed.length)}>
        {failed.map((o) => (
          <Text key={o.id} size="xs">{t.failedItem(titleOf(o.id), String(o.error))}</Text>
        ))}
        <Button size="sm" variant="ghost" onPress={() => (set(outcomes, null), set(picked, failed.map((o) => o.id)))}>
          {failed.length ? t.selectFailed : t.continue}
        </Button>
      </Callout>
    )
  }
  if (read(confirming))
    return (
      <Callout tone="warning" title={t.willDo(ids.length, label)}>
        {what === 'comment' ? <Text size="sm">{t.commentRuns(ids.length)}</Text> : null}
        <Row gap="xs">
          <Button
            size="sm"
            tone="accent"
            disabled={read(busy)}
            onPress={async () => {
              const out = await write(ids, what === 'comment' ? `comment:${read(batchText)}` : what)
              set(confirming, false)
              if (out) set(outcomes, out)
            }}
          >
            {t.confirm(ids.length)}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(confirming, false)}>
            {t.cancel}
          </Button>
        </Row>
      </Callout>
    )
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Text size="sm">{t.picked(ids.length)}</Text>
        <Select
          label={t.action}
          labelHidden
          value={what}
          options={[...s.statuses.filter((st) => !st.archived).map((st) => ({ value: `status:${st.key}`, label: t.setTo(look(st.key).name) })), { value: 'comment', label: t.comment }]}
          onChange={(v) => set(action, v)}
        />
        <Button size="sm" disabled={!ids.length || (what === 'comment' && !read(batchText).trim())} onPress={() => set(confirming, true)}>
          {t.next}
        </Button>
      </Row>
      {what === 'comment' ? <Textarea label={t.batchComment} labelHidden rows={2} value={read(batchText)} onChange={(v) => set(batchText, v)} /> : null}
    </Stack>
  )
}

const back = () => (set(openId, null), set(detail, null))

/** Where a marked line may wrap: a Latin word with its trailing space, else one character with the closing marks after it; spaces kept as no-break. */
const units = (s: string) => (s.match(/[\w.,:;!?'"%/+()-]+ ?|.[，。、；：！？）」』】》”’…]*/gsu) ?? []).map((u) => u.replace(/ /g, ' '))

const CLOSERS = /^[.,;:!?，。、；：！？）」』】》”’…]+/

/**
 * A line of a result: `==phrase==` on a highlighter tint, `**bold**` bold. Text has no background, so a
 * marked line is a wrapping row of small pieces, the tinted ones in Boxes, and still flows like text.
 */
function Marked({ line, quiet = false, clip = false }: { line: string; quiet?: boolean; clip?: boolean }) {
  const parts = line.split(/(==[^=]+==|\*\*[^*]+\*\*)/).filter(Boolean)
  if (parts.length === 1 && parts[0] === line) return <Text size="sm" muted={quiet} truncate={clip}>{line}</Text>
  return (
    <Box direction="row" wrap>
      {parts.flatMap((p, i) => {
        const mark = p.startsWith('==')
        const bold = p.startsWith('**')
        // The closing marks after a marked phrase ride with its last piece, so they never wrap alone.
        const tail = mark || bold ? CLOSERS.exec(parts[i + 1] ?? '')?.[0] : undefined
        const pieces = units(mark || bold ? p.slice(2, -2) : i ? p.replace(CLOSERS, '') : p)
        return pieces.map((u, j) => {
          const piece = mark ? (
            <Box key={`${i}.${j}`} background="warning">
              <Text size="sm">{u}</Text>
            </Box>
          ) : (
            <Text key={`${i}.${j}`} size="sm" muted={quiet} weight={bold ? 'semibold' : 'regular'}>
              {u}
            </Text>
          )
          return tail && j === pieces.length - 1 ? (
            <Box key={`${i}.${j}`} direction="row">
              {piece}
              <Text size="sm" muted={quiet}>
                {tail}
              </Text>
            </Box>
          ) : (
            piece
          )
        })
      })}
    </Box>
  )
}

/** The lines of a result in brief: the first carries it, the rest read quieter, and with `clip` keep to one line each. */
function Lines({ of: lines, clip = false }: { of: string[]; clip?: boolean }) {
  return (
    <Stack gap="xs">
      {lines.map((l, i) => (
        <Marked key={i} line={l} quiet={i > 0} clip={clip && i > 0} />
      ))}
    </Stack>
  )
}

/** Orca's icon set has no left chevron, so the back control is a button with the glyph. */
function Back() {
  return (
    <Button size="sm" variant="outline" tooltip={t.back} onPress={back}>
      ‹
    </Button>
  )
}

function DetailView({ s }: { s: State }) {
  const d = read(detail)
  if (!d)
    return (
      <Stack gap="lg">
        <Row>
          <Back />
        </Row>
        <Skeleton lines={6} label={t.loading} />
      </Stack>
    )
  const st = look(d.status)
  const doneKey = s.statuses.find((x) => x.category === 'done' && !x.archived)?.key
  const news = read(openNews) ?? d.news
  const change = async (what: string) => {
    const out = await write([d.id], what)
    if (out && !out.some((o) => o.error)) await reloadDetail()
  }
  return (
    <Stack gap="lg">
      <Row gap="xs" align="center">
        <Back />
        {/* One link: the app where it can open, else the browser. With no known web address it would point somewhere wrong: setting appUrl brings it back. */}
        {d.webUrl ? (
          <IconButton
            icon="open-external"
            label={s.canOpenApp ? t.openApp : t.openWeb}
            variant="outline"
            size="sm"
            onPress={() => run(() => (s.canOpenApp ? plugin.request('issue.openApp', { id: d.id }) : host.call('shell.openExternal', { url: d.webUrl })))}
          />
        ) : null}
        <Box grow />
        {doneKey && s.statuses.find((x) => x.key === d.status)?.category !== 'done' ? (
          <Button size="sm" variant="outline" icon="check" disabled={read(busy)} onPress={() => void change(`status:${doneKey}`)}>
            {t.done}
          </Button>
        ) : null}
        {read(tab) === 'inbox' ? (
          <Button size="sm" variant="outline" onPress={() => run(() => plugin.request('inbox.unread', { id: d.id }).then(back))}>
            {t.markUnread}
          </Button>
        ) : null}
      </Row>
      <Stack gap="xs">
        <Heading level={1}>{d.title}</Heading>
        {/* Status and assignee are shown once, by the controls that change them. */}
        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">
            {d.identifier}
          </Text>
          <Mark status={d.status} />
          <Select
            label={t.statusLabel}
            labelHidden
            value={d.status}
            options={[
              ...s.statuses.filter((x) => !x.archived || x.key === d.status).map((x) => ({ value: x.key, label: look(x.key).name })),
              ...(s.statuses.some((x) => x.key === d.status) ? [] : [{ value: d.status, label: st.name }])
            ]}
            disabled={read(busy)}
            onChange={(v) => void change(`status:${v}`)}
          />
          <Select
            label={t.assignee}
            labelHidden
            value={d.assignee || 'none'}
            options={s.options.assignee ?? []}
            disabled={read(busy)}
            onChange={(v) => void change(`assignee:${v === 'none' ? '' : v}`)}
          />
        </Row>
      </Stack>
      {d.conclusion ? (
        <Stack gap="sm">
          {d.conclusion.label ? (
            <Row>
              <Badge>{d.conclusion.label}</Badge>
            </Row>
          ) : null}
          <Lines of={d.conclusion.lines} />
        </Stack>
      ) : null}
      {d.children.length ? (
        <Stack gap="xs">
          {d.progress ? (
            <Row justify="end">
              <Done of={d.progress} />
            </Row>
          ) : null}
          <Tree data={{ sections: [{ title: '', unreadCount: 0, latest: 0, nodes: d.children }], total: d.children.length, error: null }} empty="" />
        </Stack>
      ) : null}
      {news?.lines.length ? (
        // The newest word on the issue sits on its own surface, apart from the issue's standing result; the comments below have it in full.
        <Box background="muted" radius="md" padding="sm" gap="xs">
          <Text muted size="xs">{[news.actor || t.unknown, t.ago(age(news.at, Date.now())), news.label].filter(Boolean).join(' · ')}</Text>
          <Lines of={news.lines} clip />
        </Box>
      ) : null}
      <Collapsible title={t.comments(d.comments.length)}>
        <Stack gap="sm">
          {d.comments.map((c, i) => (
            <Stack key={`${c.at}-${i}`} gap="none">
              <Text size="xs" muted>{`${c.author || t.unknown} · ${t.ago(age(c.at, Date.now()))}`}</Text>
              <Markdown content={c.content} />
            </Stack>
          ))}
        </Stack>
      </Collapsible>
      <Textarea label={t.comment} labelHidden placeholder={t.comment} rows={2} value={read(comment)} onChange={(v) => set(comment, v)} />
      <Row>
        <Button
          size="sm"
          disabled={!read(comment).trim() || read(busy)}
          onPress={async () => {
            await change(`comment:${read(comment)}`)
            set(comment, '')
          }}
        >
          {t.send}
        </Button>
      </Row>
    </Stack>
  )
}

function ConnectView({ s }: { s: State }) {
  const f = read(form)
  const save = async () => {
    const next = await run(() => plugin.request('connect', { serverUrl: f.serverUrl ?? s.serverUrl, workspace: f.workspace ?? s.workspaceSetting, token: f.token }))
    set(form, {})
    if (next) {
      set(state, next)
      if (next.conn === 'ok') set(settingsOpen, false)
    }
  }
  return (
    <Stack gap="sm">
      <Heading level={2}>{t.connect}</Heading>
      {s.conn === 'off' && s.message ? <Callout tone="warning">{s.message}</Callout> : null}
      <Input label="Server URL" defaultValue={s.serverUrl} onChange={(v) => update(form, (x) => ({ ...x, serverUrl: v }))} />
      <Field label={t.workspace} description={t.workspaceHint}>
        <Input label={t.workspace} labelHidden placeholder={t.workspacePlaceholder} defaultValue={s.workspaceSetting} onChange={(v) => update(form, (x) => ({ ...x, workspace: v }))} />
      </Field>
      <Input label="Token" type="password" placeholder={s.conn === 'off' ? 'mul_…' : t.tokenSaved} value={f.token ?? ''} onChange={(v) => update(form, (x) => ({ ...x, token: v }))} />
      <Row gap="xs">
        <Button tone="accent" disabled={read(busy) || (s.conn === 'off' && !f.token?.trim())} onPress={save}>
          {t.connect}
        </Button>
        {s.conn !== 'off' ? (
          <Button variant="ghost" onPress={() => set(settingsOpen, false)}>
            {t.back}
          </Button>
        ) : null}
        {s.conn !== 'off' ? (
          <Button variant="ghost" tone="danger" onPress={() => run(async () => set(state, await plugin.request('disconnect')))}>
            {t.disconnect}
          </Button>
        ) : null}
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const s = read(state)
  const n = read(notice)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading>{t.title}</Heading>
        <Row gap="none">
          <IconButton icon="refresh" label={t.refresh} variant="ghost" size="sm" disabled={!s || s.conn === 'off'} onPress={() => run(async () => set(state, await plugin.request('refresh')))} />
          <IconButton icon="settings" label={t.connection} variant="ghost" size="sm" onPress={() => set(settingsOpen, !read(settingsOpen))} />
        </Row>
      </Row>
      {n ? (
        <Callout tone={n.tone}>
          <Row justify="between" align="center">
            <Text size="sm">{n.text}</Text>
            <IconButton icon="close" label={t.close} variant="ghost" size="xs" onPress={() => set(notice, null)} />
          </Row>
        </Callout>
      ) : null}
      {!s ? (
        <Skeleton lines={4} label={t.loading} />
      ) : read(settingsOpen) || s.conn === 'off' ? (
        <ConnectView s={s} />
      ) : read(openId) ? (
        <DetailView s={s} />
      ) : (
        <Stack gap="sm">
          {s.conn === 'auth' || s.conn === 'error' ? (
            <Callout tone="danger" title={s.conn === 'auth' ? t.badToken : t.cannotConnect}>
              {s.message}
            </Callout>
          ) : null}
          <Tabs
            label={t.views}
            value={read(tab)}
            onChange={(v) => {
              set(listing, null)
              set(board, null)
              set(selecting, false)
              requery(() => set(tab, v))
            }}
          >
            <Tab value="inbox" label={t.inboxTab(s.unread)}>
              <InboxTab />
            </Tab>
            <Tab value="issues" label={t.issuesTab}>
              <IssuesTab s={s} />
            </Tab>
            <Tab value="board" label={t.boardTab}>
              <BoardTab />
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
