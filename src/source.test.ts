import { assert, describe, test } from 'orca/testing'
import { parseIssue } from './multica'
import { filtersOf, issueListQuery, registerTaskSource, taskSourceHandlers, toneOf, toItem, type SourceDeps, type TaskSourceHandlers } from './source'
import { setLocale } from './i18n'
import { type State } from './protocol'

// Wording assertions follow the worker tests: the Chinese locale.
setLocale('zh-CN')

const STATE: State = {
  conn: 'ok',
  message: '',
  user: 'Alice',
  workspace: 'acme',
  serverUrl: 'https://api.multica.example',
  workspaceSetting: 'acme',
  live: true,
  unread: 0,
  statuses: [
    { key: 'todo', name: 'Todo', category: 'unstarted', archived: false },
    { key: 'in_progress', name: 'In Progress', category: 'started', archived: false },
    { key: 'qa_check', name: '验收', category: 'started', archived: false },
    { key: 'done', name: 'Done', category: 'done', archived: false },
    { key: 'cancelled', name: '已取消', category: 'closed', archived: false },
    { key: 'old_one', name: 'Old', category: 'started', archived: true }
  ],
  counts: { todo: 2, qa_check: 1 },
  options: {
    assignee: [{ value: 'none', label: '未分配' }, ...Array.from({ length: 150 }, (_, i) => ({ value: `agent:a${i}`, label: `A${i}` }))],
    label: Array.from({ length: 150 }, (_, i) => ({ value: `l${i}`, label: `L${i}` }))
  },
  canOpenApp: false
}

const deps: SourceDeps = {
  // No session here: handlers must fail their not-connected path on their own.
  need: () => {
    throw new Error('no session in this test')
  },
  state: STATE,
  appUrl: () => 'https://app.example.com',
  slug: () => 'acme',
  nameOf: (a) => (a === 'agent:a1' ? 'Builder' : '')
}

const raw = (over: Record<string, unknown> = {}) => ({
  id: '9d2b1a5e-0000-4000-8000-000000000001',
  identifier: 'ACME-1',
  title: 'Issue 1',
  status: 'todo',
  status_category: 'todo',
  parent_issue_id: null,
  project_id: 'p1',
  assignee_type: 'agent',
  assignee_id: 'a1',
  labels: [
    { id: 'l1', name: 'ui' },
    { id: 'l2', name: 'x'.repeat(80) }
  ],
  description: '## Goal\n\nFix the thing quickly. Today.',
  updated_at: '2026-12-11T10:00:00.000Z',
  ...over
})

describe('task source mapping', () => {
  test('item: identifier in the title, status tone, owner, labels, ISO date, web link, recipe', () => {
    const i = parseIssue(raw())
    assert.deepEqual(toItem(i, deps, '## Goal\n\nFix the thing quickly. Today.'), {
      id: i.id,
      title: 'ACME-1 Issue 1',
      status: { label: 'Todo', tone: 'open' },
      owner: 'Builder',
      labels: ['ui', 'x'.repeat(64)],
      updatedAt: '2026-12-11T10:00:00.000Z',
      summary: 'Fix the thing quickly. Today.',
      url: 'https://app.example.com/acme/issues/ACME-1',
      start: { workspaceName: 'acme-1', agentPrompt: '## Goal\n\nFix the thing quickly. Today.' }
    })
  })

  test('item: a custom status takes its catalog name and its category tone', () => {
    const item = toItem(parseIssue(raw({ status: 'qa_check', status_category: 'in_progress' })), deps)
    assert.deepEqual(item.status, { label: '验收', tone: 'active' })
  })

  test('item: an unknown status falls back to the key with a neutral tone', () => {
    const item = toItem(parseIssue(raw({ status: 'mystery', status_category: 'mystery' })), deps)
    assert.deepEqual(item.status, { label: 'mystery', tone: 'open' })
  })

  test('item: without an identifier, app link, or description it degrades quietly', () => {
    const i = parseIssue(raw({ identifier: '', description: null, assignee_id: null, labels: [] }))
    const item = toItem(i, { ...deps, appUrl: () => '' }, '')
    assert.equal(item.title, 'Issue 1')
    assert.equal(item.owner, undefined)
    assert.equal(item.labels, undefined)
    assert.equal(item.url, undefined)
    assert.equal(item.summary, undefined)
    assert.ok(item.start && !('agentPrompt' in item.start))
    assert.ok(item.start!.workspaceName!.startsWith('multica-'))
  })

  test('item: an app URL that is not http(s) is dropped, not passed on', () => {
    const item = toItem(parseIssue(raw()), { ...deps, appUrl: () => 'ftp://files.example.com' }, '')
    assert.equal(item.url, undefined)
  })

  test('tone: built-ins keep their fine grain, categories decide the rest', () => {
    assert.equal(toneOf('todo', 'unstarted'), 'open')
    assert.equal(toneOf('backlog', 'unstarted'), 'open')
    assert.equal(toneOf('in_progress', 'started'), 'active')
    assert.equal(toneOf('in_review', 'started'), 'review')
    assert.equal(toneOf('blocked', 'started'), 'blocked')
    assert.equal(toneOf('done', 'done'), 'done')
    assert.equal(toneOf('cancelled', 'closed'), 'closed')
    assert.equal(toneOf('shipping', 'started'), 'active')
    assert.equal(toneOf('shipped', 'done'), 'done')
    assert.equal(toneOf('wip', 'elsewhere'), 'open')
  })

  test('filters: all and any first, then the workspace values, capped at 100 options', () => {
    const filters = filtersOf(STATE)
    assert.deepEqual(filters.map((f) => f.id), ['status', 'assignee', 'label'])
    assert.deepEqual(filters[0].options[0], { value: 'all', label: '全部' })
    assert.deepEqual(filters[0].options[1], { value: 'todo', label: 'Todo', count: 2 })
    assert.ok(!filters[0].options.some((o) => o.value === 'old_one'), 'an archived status without issues is not offered')
    assert.ok(filters[0].options.some((o) => o.value === 'cancelled'), 'a live status stays even when empty')
    assert.equal(filters[1].options[0], { value: 'any', label: '任意' })
    assert.equal(filters[1].options.length, 100, 'the host refuses more than 100 options')
    assert.equal(filters[1].options[1].value, 'none')
    assert.equal(filters[2].options.length, 100)
    assert.deepEqual(filters[1].defaultValue, 'any')
    assert.deepEqual(filters[0].defaultValue, 'all')
  })

  test('query: search passes through, all leaves the status out, filters become their params', () => {
    assert.deepEqual(issueListQuery(' fix me ', {}), { q: 'fix me', limit: 100, sort: 'updated_at', direction: 'desc' })
    assert.deepEqual(issueListQuery('', { status: 'all', assignee: 'any', label: 'any' }), {
      q: '',
      limit: 100,
      sort: 'updated_at',
      direction: 'desc'
    })
    assert.deepEqual(issueListQuery('', { status: 'todo', assignee: 'none', label: 'l1' }), {
      q: '',
      limit: 100,
      sort: 'updated_at',
      direction: 'desc',
      status: 'todo',
      include_no_assignee: 'true',
      label_ids: 'l1'
    })
    assert.deepEqual(issueListQuery('', { assignee: 'agent:a1' }), {
      q: '',
      limit: 100,
      sort: 'updated_at',
      direction: 'desc',
      assignee_filters: 'agent:a1'
    })
  })
})

describe('task source registration', () => {
  test('a host without task sources: a quiet no-op', () => {
    assert.equal(registerTaskSource({}, deps), false)
    assert.equal(registerTaskSource({ tasks: {} }, deps), false)
  })

  test('a host with the API: registers one multica source; it fails offline', async () => {
    let registered: { id: string; handlers: TaskSourceHandlers } | null = null
    const ok = registerTaskSource({ tasks: { registerSource: (id, handlers) => void (registered = { id, handlers }) } }, deps)
    assert.ok(ok)
    assert.equal(registered!.id, 'multica')
    await assert.rejects(registered!.handlers.list({ query: '', filters: {} }, null), /no session in this test/)
    await assert.rejects(registered!.handlers.get({ itemId: 'not-an-id' }, null), /无效的问题 ID/)
    await assert.rejects(registered!.handlers.get({ itemId: '9d2b1a5e-0000-4000-8000-000000000001' }, null), /no session in this test/)
  })
})
