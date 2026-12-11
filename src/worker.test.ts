import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { issue, note, startServer, TOKEN, uid } from '../test/server'
import { timing, type SocketCtor } from './multica'
import type { Detail, Listing, Outcome, State } from './protocol'
import * as main from './worker'
import { setLocale } from './i18n'

// The assertions read the Chinese wording; English is covered in i18n.test.ts.
setLocale('zh-CN')
timing.retryMs = 1
timing.reconnectMs = 20
main.system.Socket = undefined

type Fake = Awaited<ReturnType<typeof startServer>>
let fake: Fake | null = null
let other: Fake | null = null
let worker: TestWorker | null = null
afterEach(async () => {
  await worker?.deactivate()
  worker = null
  await fake?.close()
  await other?.close()
  fake = other = null
  main.system.Socket = undefined
  timing.secondMs = 1000
  sockets.length = 0
})

type Params = Record<string, unknown>
const calls = (m: string) => worker!.host.callsOf(m) as Params[]
const bar = () => calls('statusBar.update').at(-1) as { text: string; tone: string }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const state = async () => (await worker!.request('state.get')) as State
const secrets = (f: Fake) => ({ token: TOKEN, tokenOrigin: f.url })

/** A realtime socket the test drives; `open` is false once closed. */
const sockets: { url: string; sent: string[]; open: boolean; fire: (m: unknown) => void; drop: () => void }[] = []
class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  me = { url: '', sent: [] as string[], open: true, fire: (m: unknown) => this.onmessage?.({ data: JSON.stringify(m) }), drop: () => this.close() }
  constructor(url: string) {
    this.me.url = url
    sockets.push(this.me)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(d: string) {
    this.me.sent.push(d)
  }
  close() {
    if (!this.me.open) return
    this.me.open = false
    this.onclose?.()
  }
}
const live = () => (main.system.Socket = FakeSocket as unknown as SocketCtor)
const openSockets = () => sockets.filter((s) => s.open)

async function start(data: Parameters<typeof startServer>[0] = {}, settings: Params = {}, withToken = true) {
  fake = await startServer(data)
  const host = mockHost({ settings: { serverUrl: fake.url, workspace: 'acme', ...settings }, secrets: withToken ? secrets(fake) : {} })
  worker = await mountWorker(main, { host })
  return settled()
}

/** The worker syncs in the background after activation; wait for it to go quiet. */
async function settled(): Promise<State> {
  for (let i = 0; i < 300; i++) {
    const s = await state()
    const quiet = fake!.seen.length
    await sleep(15)
    if (s.conn !== 'connecting' && fake!.seen.length === quiet) return state()
  }
  throw new Error('worker never settled')
}

describe('worker', () => {
  test('no token: off, no network, status bar says so', async () => {
    const s = await start({}, {}, false)
    assert.equal(s.conn, 'off')
    assert.equal(fake!.seen.length, 0)
    assert.equal(bar().text, 'Multica Inbox 未连接')
    assert.deepEqual(worker!.refusals, [])
  })

  test('inbox: one row per issue, ancestors fetched by id, unread on the status bar', async () => {
    const epic = issue(1, { status: 'done' })
    const child = issue(2, { parent_issue_id: uid(1) })
    const loose = issue(3, { project_id: null })
    const s = await start({ issues: [epic, child, loose], inbox: [note(child, 5, { read: true }), note(child, 2), note(loose, 9, { read: true, issue_project_id: null })] })
    assert.deepEqual([s.conn, s.unread], ['ok', 1])
    const inbox = (await worker!.request('inbox.get')) as Listing
    assert.deepEqual(
      inbox.sections.map((x) => [x.title, x.unreadCount]),
      [
        ['Web', 1],
        ['未归项目', 0]
      ]
    )
    const root = inbox.sections[0].nodes[0]
    assert.deepEqual([root.key, root.dim, root.status], [uid(1), true, 'done'], 'a done ancestor is fetched too')
    assert.deepEqual([root.children[0].key, root.children[0].news?.actor, root.children[0].news?.lines], [uid(2), 'Builder', ['**Update** 2']])
    const lookups = fake!.seen.filter((r) => r.query.has('ids')).map((r) => r.query.get('ids')!.split(',').sort())
    assert.deepEqual(lookups, [[uid(2), uid(3)], [uid(1)]], 'notified issues first, then their parents')
    assert.equal(bar().text, '收件箱 1')
    const before = fake!.seen.length
    await worker!.command('multica-inbox.refresh')
    assert.equal(fake!.seen.slice(before).filter((r) => r.query.has('ids')).length, 0, 'the next poll reuses cached issues')
    assert.deepEqual(worker!.refusals, [])
  })

  test('sub-issue progress counts every child, notified or not, from one request; detail lists the children', async () => {
    const kids = [issue(2, { parent_issue_id: uid(1), status: 'done' }), issue(3, { parent_issue_id: uid(1), status: 'cancelled' }), issue(4, { parent_issue_id: uid(1) })]
    await start({ issues: [issue(1), ...kids], inbox: [note(kids[2], 1)] })
    const root = ((await worker!.request('inbox.get')) as Listing).sections[0].nodes[0]
    assert.deepEqual([root.key, root.progress, root.children.length], [uid(1), [2, 3], 1])
    assert.equal(fake!.seen.filter((r) => r.path === '/api/issues/child-progress').length, 1)
    const d = (await worker!.request('issue.get', { id: uid(1) })) as Detail
    assert.deepEqual([d.progress, d.children.map((c) => c.key).sort()], [[2, 3], kids.map((k) => k.id).sort()])
  })

  test('opening an inbox row reads its issue at once, then on the server; a failure puts it back', async () => {
    const [a, b] = [issue(1), issue(2)]
    await start({ issues: [a, b], inbox: [note(a, 9), note(a, 3), note(b, 1)] })
    assert.equal((await state()).unread, 2)
    fake!.delay = (r) => (r.method === 'POST' ? 100 : 0)
    const done = worker!.request('inbox.read', { id: uid(1) })
    await sleep(40)
    const row = () => ((worker!.posts.filter((p) => p.event === 'inbox').at(-1)!.payload as Listing).sections[0].nodes.find((n) => n.key === uid(1)))!
    assert.deepEqual([(await state()).unread, bar().text, row().unread, fake!.inbox.filter((n) => n.read).length], [1, '收件箱 1', false, 0], 'shown read before the server answers')
    await done
    assert.deepEqual(
      fake!.seen.filter((r) => r.method === 'POST').map((r) => r.path),
      [`/api/inbox/n-${uid(1)}-3/read`],
      'one call, on the newest unread notification'
    )
    assert.deepEqual(fake!.inbox.map((n) => n.read), [true, true, false])
    fake!.fail = (r) => (r.method === 'POST' ? 500 : undefined)
    await assert.rejects(worker!.request('inbox.read', { id: uid(2) }), /未能标为已读/)
    assert.deepEqual([(await state()).unread, bar().text, row().unread], [1, '收件箱 1', false])
    const two = ((await worker!.request('inbox.get')) as Listing).sections[0].nodes.find((n) => n.key === uid(2))!
    assert.equal(two.unread, true, 'put back after the failure')
    await worker!.request('inbox.read', { id: uid(1) })
    assert.equal(fake!.seen.filter((r) => r.method === 'POST').length, 2, 'an issue with nothing unread costs no call')
  })

  test('statuses: counted and listed by exact key, custom ones included, never by category', async () => {
    const keys = ['in_review', 'in_review', 'in_progress', 'blocked', 'qa_check', 'todo', 'backlog', 'parked']
    const s = await start({ issues: keys.map((status, n) => issue(n + 1, { status })) })
    assert.deepEqual(
      s.statuses.map((x) => x.key),
      ['backlog', 'todo', 'parked', 'in_progress', 'in_review', 'qa_check', 'blocked', 'done', 'cancelled']
    )
    assert.equal(s.statuses.find((x) => x.key === 'qa_check')!.name, '验收')
    assert.deepEqual(s.counts, { backlog: 1, todo: 1, parked: 1, in_progress: 1, in_review: 2, qa_check: 1, blocked: 1, done: 0, cancelled: 0 })
    const review = (await worker!.request('issues.query', { status: 'in_review', text: '', filters: {}, groupBy: 'parent' })) as Listing
    const asked = fake!.seen.filter((r) => r.path === '/api/issues').at(-1)!.query
    assert.deepEqual([review.total, asked.get('status'), asked.get('status_category')], [2, 'in_review', null])
    const qa = (await worker!.request('issues.query', { status: 'qa_check', text: '', filters: {}, groupBy: 'parent' })) as Listing
    assert.deepEqual([qa.total, qa.sections[0].nodes[0].status], [1, 'qa_check'])
    // A status write sends the key itself, custom ones too.
    await worker!.request('issues.update', { ids: [uid(1)], status: 'qa_check' })
    assert.equal(((await worker!.request('issue.get', { id: uid(1) })) as Detail).status, 'qa_check')
    assert.equal((await state()).counts.qa_check, 2)
  })

  test('board: every status at once, grouped in the catalog order, children nested, empty groups dropped', async () => {
    const a = issue(1, { status: 'todo' })
    const [b, c] = [issue(2, { status: 'in_review' }), issue(3, { status: 'in_review', parent_issue_id: uid(2) })]
    await start({ issues: [a, b, c] })
    const board = (await worker!.request('board.query', { text: '', filters: {} })) as Listing
    assert.deepEqual(board.sections.map((s) => [s.title, s.unreadCount]), [['Todo', 1], ['In Review', 2]])
    assert.deepEqual(board.sections[1].nodes[0].children.map((n) => n.key), [uid(3)])
    assert.equal(board.total, 3)
    const searched = (await worker!.request('board.query', { text: 'issue 2', filters: {} })) as Listing
    assert.deepEqual(searched.sections.map((s) => s.title), ['In Review'])
    const filtered = (await worker!.request('board.query', { text: '', filters: { assignee: ['none'] } })) as Listing
    assert.deepEqual(filtered.sections, [], 'nobody is unassigned here')
    fake!.raw = (s, res) => {
      if (s.path !== '/api/issues' || s.query.get('limit') !== '100' || s.query.get('status') !== 'in_review') return false
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'injected' }))
      return true
    }
    const broken = (await worker!.request('board.query', { text: '', filters: {} })) as Listing
    assert.deepEqual([broken.error, broken.sections.map((s) => s.title)], ['500 injected', ['Todo']], 'a broken status is named while the rest still show')
    fake!.raw = null
    fake!.fail = (s) => (s.path === '/api/issues' && s.query.get('limit') === '100' ? 500 : undefined)
    await assert.rejects(worker!.request('board.query', { text: '', filters: {} }), /500 injected/, 'every status broken is an error')
  })

  test("the panel's language words the status bar and section titles, and is kept for the next start", async () => {
    const a = issue(1, { project_id: null })
    await start({ issues: [a], inbox: [note(a, 1)] })
    try {
      await worker!.request('locale.set', { locale: 'en-US' })
      const titles = ((await worker!.request('inbox.get')) as Listing).sections.map((s) => s.title)
      assert.deepEqual([bar().text, titles, worker!.host.data().storage.locale], ['Inbox 1', ['No project'], 'en-US'])
    } finally {
      setLocale('zh-CN')
    }
  })

  test('one notification per poll with new unread issues, never on the first sync, and it can be off', async () => {
    const list = [issue(1), issue(2), issue(3)]
    await start({ issues: list, inbox: [note(list[0], 1)] })
    assert.equal(calls('notifications.show').length, 0, 'first sync')
    fake!.inbox.push(note(list[1], 1), note(list[2], 1), note(list[0], 0))
    await worker!.command('multica-inbox.refresh')
    assert.deepEqual(calls('notifications.show'), [{ title: 'Multica Inbox：2 个新问题', body: 'Issue 2\nIssue 3' }])
    await worker!.command('multica-inbox.refresh')
    assert.equal(calls('notifications.show').length, 1, 'the same unread set says nothing')
    await worker!.deactivate()
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake!.url, notifyInbox: false }, secrets: secrets(fake!) }) })
    await settled()
    fake!.issues.push(issue(4))
    fake!.inbox.push(note(issue(4), 0))
    await worker!.command('multica-inbox.refresh')
    assert.equal(calls('notifications.show').length, 0)
  })

  test('the inbox snapshot shows before the network answers', async () => {
    fake = await startServer()
    const listing: Listing = { sections: [{ title: 'Web', unreadCount: 4, latest: 1, nodes: [] }], total: 4, error: null }
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake.url }, storage: { inbox: { listing, unread: 4 } } }) })
    assert.deepEqual(await worker.request('inbox.get'), listing)
    assert.equal((await state()).unread, 4)
  })

  test('an inbox failure stays on the inbox; the rest syncs', async () => {
    fake = await startServer({ issues: [issue(1)] })
    fake.fail = (r) => (r.path === '/api/inbox' ? 404 : undefined)
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake.url }, secrets: secrets(fake) }) })
    const s = await settled()
    assert.deepEqual([s.conn, s.counts.todo], ['ok', 1])
    assert.match(String(((await worker.request('inbox.get')) as Listing).error), /404/)
  })

  test('reads retry once on 5xx; a 401 is an auth error with a red status bar', async () => {
    let failures = 1
    fake = await startServer({ issues: [issue(1)] })
    fake.fail = (r) => (r.path === '/api/me' && failures-- > 0 ? 503 : undefined)
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake.url }, secrets: secrets(fake) }) })
    assert.equal((await settled()).conn, 'ok')
    await worker.deactivate()
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake.url }, secrets: { token: 'mul_revoked', tokenOrigin: fake.url } }) })
    assert.equal((await settled()).conn, 'auth')
    assert.equal(bar().tone, 'danger')
  })

  test('a refused token is not polled again until refresh', async () => {
    timing.secondMs = 5
    fake = await startServer({ issues: [issue(1)] })
    const host = mockHost({ settings: { serverUrl: fake.url, pollIntervalSec: 20 }, secrets: { token: 'mul_revoked', tokenOrigin: fake.url } })
    worker = await mountWorker(main, { host })
    assert.equal((await settled()).conn, 'auth')
    const me = () => fake!.seen.filter((r) => r.path === '/api/me').length
    await sleep(300)
    assert.equal(me(), 1, 'no poll after a 401')
    await worker.request('refresh')
    assert.equal(me(), 2, 'refresh tries again')
  })

  test('redirects are refused, oversized answers cut off, parent chains bounded', async () => {
    const chain = Array.from({ length: 30 }, (_, n) => issue(n + 1, { parent_issue_id: uid(n + 2) }))
    await start({ issues: chain, inbox: [note(chain[0], 1)] })
    assert.equal((await state()).conn, 'ok')
    const rounds = fake!.seen.filter((r) => r.path === '/api/issues' && r.query.get('ids')).length
    assert.equal(rounds, 10, 'ten rounds at most: the inbox issue, then its parents a level at a time')
    fake!.raw = (r, res) => {
      const big = r.path === '/api/inbox'
      if (!big && r.path !== `/api/issues/${uid(1)}`) return false
      res.writeHead(big ? 200 : 302, big ? {} : { location: 'http://evil.example/' })
      res.end(big ? `[${' '.repeat(9 << 20)}]` : '')
      return true
    }
    await worker!.request('refresh')
    assert.match(String(((await worker!.request('inbox.get')) as Listing).error), /超过 8 MB/)
    const seen = fake!.seen.length
    await assert.rejects(worker!.request('issue.get', { id: uid(1) }), /302 服务器要求跳转/)
    await sleep(50)
    assert.equal(fake!.seen.slice(seen).filter((r) => r.path === `/api/issues/${uid(1)}`).length, 1, 'asked once, the redirect not followed')
  })

  test('workspace: by slug or id, the only one when empty, otherwise an error naming the choices', async () => {
    const two = [
      { id: 'w1', slug: 'acme' },
      { id: 'w2', slug: 'other' }
    ]
    assert.equal((await start({ workspaces: two }, { workspace: 'W1' })).workspace, 'acme')
    for (const r of fake!.seen.filter((x) => !['/api/me', '/api/workspaces'].includes(x.path))) assert.equal(r.headers['x-workspace-id'], 'w1', r.path)
    await worker!.deactivate()
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: fake!.url }, secrets: secrets(fake!) }) })
    const s = await settled()
    assert.deepEqual([s.conn, s.message], ['error', '请填写工作区：acme、other'])
  })

  test('connect saves the token for its server only; disconnect forgets it', async () => {
    fake = await startServer({ issues: [issue(1)], inbox: [note(issue(1), 1)] })
    const host = mockHost({ settings: {} })
    worker = await mountWorker(main, { host })
    await assert.rejects(worker.request('connect', { serverUrl: 'http://multica.example.com', workspace: '', token: TOKEN }), /https/)
    const s = (await worker.request('connect', { serverUrl: `${fake.url}/`, workspace: '', token: ` ${TOKEN} ` })) as State
    assert.deepEqual([s.conn, s.unread], ['ok', 1])
    assert.deepEqual(host.data().secrets, { token: TOKEN, tokenOrigin: fake.url })
    assert.ok(!JSON.stringify([host.data().storage, host.data().settings]).includes(TOKEN))
    const off = (await worker.request('disconnect')) as State
    assert.deepEqual([off.conn, off.unread, host.data().secrets, host.data().storage.inbox], ['off', 0, {}, undefined])
  })

  test('one press connects: new server, workspace and token in a single connect', async () => {
    fake = await startServer({ workspaces: [{ id: 'w1', slug: 'acme' }, { id: 'w2', slug: 'other' }] })
    worker = await mountWorker(main, { host: mockHost({ settings: { serverUrl: 'https://api.multica.ai', workspace: 'old' } }) })
    const s = (await worker.request('connect', { serverUrl: fake.url, workspace: 'acme', token: TOKEN })) as State
    assert.deepEqual([s.conn, s.workspace, s.message], ['ok', 'acme', ''])
  })

  test('the token never goes to a server it was not entered for', async () => {
    await start({ issues: [issue(1)] })
    other = await startServer()
    // The connect form with the token left blank; a settings change takes the same check.
    await worker!.request('connect', { serverUrl: other.url, workspace: '' })
    const s = await state()
    assert.deepEqual([s.conn, s.message], ['off', 'Server URL 已更换，请重新填写 token'])
    assert.equal(other.seen.length, 0)
    await worker!.request('connect', { serverUrl: other.url, workspace: '', token: TOKEN })
    assert.equal(other.seen[0].headers.authorization, `Bearer ${TOKEN}`, 'entered again: allowed')
  })

  test('overlapping connects leave one socket, on the latest workspace; disconnect closes it for good', async () => {
    live()
    const two = [
      { id: 'w1', slug: 'acme' },
      { id: 'w2', slug: 'other' }
    ]
    await start({ workspaces: two }, { workspace: 'other' })
    // The connect to acme is still loading when the one to other starts, and ends after it.
    fake!.delay = (r) => (r.path === '/api/config' && r.headers['x-workspace-id'] === 'w1' ? 150 : 0)
    await Promise.all([
      worker!.request('connect', { serverUrl: fake!.url, workspace: 'acme' }),
      sleep(30).then(() => worker!.request('connect', { serverUrl: fake!.url, workspace: 'other' })),
      sleep(40).then(() => worker!.request('refresh')),
      sleep(50).then(() => worker!.command('multica-inbox.refresh'))
    ])
    await settled()
    assert.equal((await state()).workspace, 'other')
    assert.deepEqual(
      openSockets().map((x) => x.url.split('=')[1]),
      ['w2']
    )
    await worker!.request('disconnect')
    await sleep(100)
    assert.deepEqual([openSockets().length, (await state()).conn], [0, 'off'], 'no reconnect after disconnect')
  })

  test('detail: newest comments first with names, web link from the server-reported app URL; ids are checked', async () => {
    await start({ issues: [issue(1)] })
    fake!.comments[uid(1)] = [
      { author_type: 'member', author_id: 'u1', content: 'first', created_at: '2026-11-01T00:00:00Z' },
      { author_type: 'agent', author_id: 'a1', content: 'second', created_at: '2026-11-02T00:00:00Z' }
    ]
    const d = (await worker!.request('issue.get', { id: uid(1) })) as Detail
    assert.deepEqual(
      d.comments.map((c) => [c.author, c.content]),
      [
        ['Builder', 'second'],
        ['Alice', 'first']
      ]
    )
    assert.deepEqual([d.conclusion, d.assigneeName, d.webUrl], [{ label: '', lines: ['Body 1'] }, 'Builder', 'https://app.example.com/acme/issues/ACME-1'], 'a plain description shows its opening')
    assert.deepEqual(d.news, { actor: 'Builder', at: Date.parse('2026-11-02T00:00:00Z'), label: '', lines: ['second'] })
    const before = fake!.seen.length
    await assert.rejects(worker!.request('issue.get', { id: '../me' }), /无效的问题 ID/)
    const out = (await worker!.request('issues.update', { ids: ['x/../../me'], status: 'done' })) as Outcome[]
    assert.match(String(out[0].error), /无效的问题 ID/)
    assert.equal(fake!.seen.slice(before).filter((r) => r.method !== 'GET').length, 0)
  })

  test('writes: one call per issue, suppress_run, plain comments, per-issue failures, cached inbox issue refreshed', async () => {
    await start({ issues: [issue(1), issue(2)], inbox: [note(issue(1), 1)] })
    fake!.fail = (r) => (r.method === 'PUT' && r.path.endsWith(uid(2)) ? 422 : undefined)
    const out = (await worker!.request('issues.update', { ids: [uid(1), uid(2), uid(9)], status: 'done' })) as Outcome[]
    assert.deepEqual(
      out.map((o) => [o.id, o.error?.slice(0, 3) ?? null]),
      [
        [uid(1), null],
        [uid(2), '422'],
        [uid(9), '404']
      ]
    )
    assert.deepEqual(fake!.seen.find((r) => r.method === 'PUT')!.body, { suppress_run: true, status: 'done' })
    const inbox = (await worker!.request('inbox.get')) as Listing
    assert.equal(inbox.sections[0].nodes[0].status, 'done', 'the inbox row shows the status just written')
    await worker!.request('issues.update', { ids: [uid(1)], assignee: '' })
    assert.deepEqual(fake!.seen.filter((r) => r.method === 'PUT').at(-1)!.body, { suppress_run: true, assignee_type: null, assignee_id: null })
    await worker!.request('issues.comment', { ids: [uid(1), uid(2)], text: '看过了 @Builder' })
    assert.deepEqual(
      fake!.seen.filter((r) => r.method === 'POST').map((r) => r.body),
      [{ content: '看过了 @Builder' }, { content: '看过了 @Builder' }]
    )
    assert.equal((await state()).counts.done, 1)
    assert.ok(worker!.posts.some((p) => p.event === 'stale'))
  })

  test('no known web address: no link, and open in app refuses (the appUrl setting is the next test)', async () => {
    fake = await startServer({ issues: [issue(1)] })
    fake.config = { daemon_setup_target: 'self_host' }
    const host = mockHost({ settings: { serverUrl: fake.url, workspace: 'acme' }, secrets: secrets(fake) })
    worker = await mountWorker(main, { host })
    await settled()
    assert.equal(((await worker.request('issue.get', { id: uid(1) })) as Detail).webUrl, '')
    const real = { ...main.system }
    Object.assign(main.system, { platform: 'darwin', open: async () => {} })
    try {
      await assert.rejects(worker.request('issue.openApp', { id: uid(1) }), /Web address/)
    } finally {
      Object.assign(main.system, real)
    }
  })

  test('mark unread puts the newest notification of a read issue back on the server and in the tree', async () => {
    const a = issue(1)
    await start({ issues: [a], inbox: [note(a, 9, { read: true }), note(a, 3, { read: true })] })
    assert.equal((await state()).unread, 0)
    await worker!.request('inbox.unread', { id: uid(1) })
    assert.deepEqual(fake!.seen.filter((r) => r.method === 'POST').map((r) => r.path), [`/api/inbox/n-${uid(1)}-3/unread`])
    assert.deepEqual([(await state()).unread, fake!.inbox.map((n) => n.read)], [1, [true, false]])
    await worker!.request('inbox.unread', { id: uid(1) })
    assert.equal(fake!.seen.filter((r) => r.method === 'POST').length, 1, 'already unread: no call')
  })

  test('open in app hands multica://open/issue?url=<issue page> to the OS opener', async () => {
    await start({ issues: [issue(1)] }, { appUrl: 'https://multica.example.com/' })
    const real = { ...main.system }
    const opened: string[] = []
    Object.assign(main.system, { platform: 'darwin', open: async (u: string) => void opened.push(u) })
    try {
      await worker!.request('issue.openApp', { id: uid(1) })
      assert.deepEqual(opened, ['multica://open/issue?url=https%3A%2F%2Fmultica.example.com%2Facme%2Fissues%2FACME-1'])
      main.system.open = async (u: string) => {
        if (u.startsWith('multica:')) throw new Error('no application knows how to open URL')
        opened.push(u)
      }
      await worker!.request('issue.openApp', { id: uid(1) })
      assert.equal(opened.at(-1), 'https://multica.example.com/acme/issues/ACME-1', 'without the app, the same page in the browser')
      main.system.open = async () => {
        throw new Error('spawn ENOENT')
      }
      await assert.rejects(worker!.request('issue.openApp', { id: uid(1) }), /无法打开 Multica 应用/)
      main.system.platform = 'linux'
      await assert.rejects(worker!.request('issue.openApp', { id: uid(1) }), /macOS/)
    } finally {
      Object.assign(main.system, real)
    }
  })

  describe('realtime', () => {
    const inboxReads = (from: number) => fake!.seen.slice(from).filter((r) => r.path === '/api/inbox').length

    test('authenticates with the token; events batch into one sync; unrelated events are ignored', async () => {
      live()
      timing.secondMs = 50
      await start({ issues: [issue(1)] })
      assert.equal(sockets[0].url, `${fake!.url.replace('http', 'ws')}/ws?workspace_id=w1`)
      assert.deepEqual(JSON.parse(sockets[0].sent[0]), { type: 'auth', payload: { token: TOKEN } })
      sockets[0].fire({ type: 'auth_ack' })
      assert.equal((await state()).live, true)
      let from = fake!.seen.length
      sockets[0].fire({ type: 'issue_reaction:added', payload: {} })
      sockets[0].fire({ type: 'issue_unread:changed', payload: {} })
      await sleep(120)
      assert.equal(fake!.seen.length, from, 'reactions and read marks change nothing shown')
      fake!.inbox.push(note(issue(1), 0))
      from = fake!.seen.length
      sockets[0].fire({ type: 'inbox:new', payload: {} })
      sockets[0].fire({ type: 'inbox:new', payload: {} })
      await sleep(150)
      assert.equal(inboxReads(from), 1)
      assert.equal((await state()).unread, 1)
    })

    test('a steady stream of events still syncs within the cap', async () => {
      live()
      timing.secondMs = 40
      await start({ issues: [issue(1)] })
      sockets[0].fire({ type: 'auth_ack' })
      const from = fake!.seen.length
      for (let i = 0; i < 12; i++) {
        sockets[0].fire({ type: 'inbox:read', payload: {} })
        await sleep(25)
      }
      assert.ok(inboxReads(from) >= 1, 'synced while events kept coming (cap: 5 × 40 ms)')
    })

    test('a reconnect resyncs; a flapping socket does not hold off the poll', async () => {
      live()
      timing.secondMs = 5
      await start({ issues: [issue(1)] }, { pollIntervalSec: 20 })
      sockets[0].fire({ type: 'auth_ack' })
      let from = fake!.seen.length
      sockets[0].drop()
      await sleep(40)
      sockets.at(-1)!.fire({ type: 'auth_ack' })
      await sleep(30)
      assert.ok(inboxReads(from) >= 1, 'caught up after re-authenticating')
      // Down: poll every 20 × 5 ms = 100 ms. The socket opens and drops every 30 ms meanwhile.
      from = fake!.seen.length
      for (let i = 0; i < 10; i++) {
        sockets.at(-1)!.drop()
        await sleep(30)
      }
      assert.ok(inboxReads(from) >= 2, `polled while flapping (${inboxReads(from)})`)
    })

    test('issue:updated refreshes a cached inbox issue; disconnect drops pending work', async () => {
      live()
      timing.secondMs = 20
      await start({ issues: [issue(1)], inbox: [note(issue(1), 1)] })
      sockets[0].fire({ type: 'auth_ack' })
      fake!.issues[0].title = 'Renamed'
      sockets[0].fire({ type: 'issue:updated', payload: { issue: { id: uid(1) } } })
      await sleep(100)
      assert.equal(((await worker!.request('inbox.get')) as Listing).sections[0].nodes[0].title, 'Renamed')
      sockets[0].fire({ type: 'inbox:new', payload: {} })
      await worker!.request('disconnect')
      await sleep(100)
      assert.deepEqual([(await state()).conn, (await state()).message], ['off', ''])
    })
  })
})
