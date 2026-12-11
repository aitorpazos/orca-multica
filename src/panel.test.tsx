import { afterEach, assert, describe, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { BOARD, DETAIL, INBOX, LISTING, OFF, STATE } from './fixtures'
import * as panel from './panel'
import type { IssueQuery, Outcome, State } from './protocol'

let view: TestPanel | null = null
afterEach(async () => {
  await view?.unmount()
  view = null
})

const sent: { name: string; input: unknown }[] = []
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = (input: any) => any
function host(extra: Record<string, Answer> = {}) {
  sent.length = 0
  const log = (name: string, answer: Answer) => (input: unknown) => (sent.push({ name, input }), answer(input))
  return mockHost({
    requests: {
      'state.get': () => STATE,
      'inbox.get': () => INBOX,
      'issues.query': log('issues.query', () => LISTING),
      'issue.get': log('issue.get', () => DETAIL),
      ...Object.fromEntries(Object.entries(extra).map(([k, f]) => [k, log(k, f)]))
    }
  })
}
const row = (title: string) => ({ role: 'button', text: new RegExp(title) })
const tree = () => JSON.stringify(view!.tree())
const queries = () => sent.filter((c) => c.name === 'issues.query').map((c) => c.input as IssueQuery)
const onIssues = { persisted: { plugin: { tab: 'issues' } } }

describe('panel', () => {
  test('without a token the connect form is shown; it saves through the worker and clears the token field', async () => {
    let state = OFF
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'state.get': () => state, connect: () => (state = STATE) }) })
    assert.ok(view.find({ text: '连接', type: 'Heading' }))
    await view.type({ label: '工作区' }, 'acme')
    await view.type({ label: 'Token' }, 'mul_fresh_paste')
    await view.press({ role: 'button', text: '连接' })
    assert.deepEqual(sent.find((c) => c.name === 'connect')!.input, { serverUrl: OFF.serverUrl, workspace: 'acme', token: 'mul_fresh_paste' })
    assert.ok(!JSON.stringify(view.persisted).includes('mul_fresh_paste'))
    assert.ok(tree().includes('收件箱 2'), 'connected: back on the tabs')
    assert.deepEqual(view.errors, [])
  })

  test('inbox first: sections, nested one-line rows with short name, badge, progress, age; unread is the weight alone', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host() })
    assert.match(view.summary().join('\n'), /"收件箱 2" selected/)
    const t = tree()
    assert.ok(t.indexOf('"Web"') < t.indexOf('"未归项目"'))
    assert.ok(view.find({ label: '收起 支付改造' }), 'a 【】 lead-in is the short name')
    assert.ok(view.find(row('回调重试')), 'same lead-in as the parent: the next part')
    assert.ok(view.find(row('对账手册')) && view.find(row('登录测试偶发失败（2026-11-28）')) && view.find(row('库存盘点与货架标签对齐，')))
    assert.equal(view.find({ text: /回调、对账与退款/ }), null, 'the rest of a title waits for the detail')
    const texts = view.findAll({ type: 'Text' })
    assert.deepEqual(
      ['@你', '需补充', '转交'].map((b) => texts.find((x) => x.text === b)?.props),
      Array(3).fill({ size: 'xs', muted: true }),
      'badges are quiet: no tone'
    )
    assert.deepEqual(
      ['退款接口', '对账手册'].map((n) => texts.find((x) => x.text === n)?.props.weight),
      ['semibold', 'regular'],
      'unread is bold, read is regular'
    )
    assert.ok(t.includes('"2/5"') && view.find({ type: 'Progress' })?.props.value === 40, 'the parent shows its sub-issues done')
    assert.ok(t.includes('"3 小时"'), 'a read row shows its age')
    const ageBox = view.findAll({ type: 'Box' }).find((b) => b.text === '3 小时')
    assert.equal(ageBox?.props.shrink, false, 'the age keeps its width; the title truncates')
    assert.ok(!t.includes('重试已加退避'), 'the notification waits for the detail view')
    assert.deepEqual([view.errors, view.warnings, view.refusals], [[], [], []])
  })

  test('collapsing a parent hides its children and stays collapsed through a refresh; one control folds all', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host() })
    const dots = () => view!.findAll({ type: 'Text', text: '●' }).filter((x) => x.props.tone === 'danger').length
    const parent = () => view!.findAll({ type: 'Text' }).find((x) => x.text === '支付改造')?.props.weight
    assert.equal(dots(), 1, 'no unread dots: only the blocked row\'s status dot is red')
    assert.equal(parent(), 'regular', 'open: the dim parent leaves the weight to its children')
    await view.press({ label: '收起 支付改造' })
    assert.equal(view.find(row('回调重试')), null)
    assert.equal(parent(), 'semibold', 'folded: the parent carries its children\'s weight')
    assert.equal(dots(), 1)
    assert.deepEqual(view.persisted.plugin?.closed, ['epic'])
    await view.post('inbox', { ...INBOX })
    assert.equal(view.find(row('回调重试')), null)
    await view.press({ label: '全部展开' })
    assert.ok(view.find(row('回调重试')))
    await view.press({ label: '全部收起' })
    assert.deepEqual(view.persisted.plugin?.closed, ['epic'])
    await view.press({ label: '收起 未归项目' })
    assert.deepEqual([view.find(row('登录测试')), !!view.find(row('支付改造'))], [null, true], 'a section folds on its own')
    assert.deepEqual(view.persisted.plugin?.closed, ['epic', '§未归项目'])
    await view.press({ label: '展开 未归项目' })
    assert.ok(view.find(row('登录测试')))
  })

  test('the inbox filters by project, and the choice persists', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host() })
    const shown = () => ['支付改造', '回调重试', '退款接口', '对账手册', '登录测试', '库存盘点'].filter((n) => view!.find(row(n)))
    assert.equal(shown().length, 6)
    await view.select({ label: '项目' }, '未归项目')
    assert.deepEqual(shown(), ['登录测试', '库存盘点'])
    assert.deepEqual(view.persisted.plugin?.inboxView, { project: '未归项目' })
  })

  test('opening a read inbox row or an issues-tab row reads nothing; a failed read shows a quiet notice', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'inbox.read': () => Promise.reject(new Error('未能标为已读：500')) }) })
    await view.press(row('对账手册'))
    assert.equal(sent.filter((c) => c.name === 'inbox.read').length, 0)
    await view.press({ text: '‹' })
    await view.press(row('退款接口'))
    await view.settled()
    assert.ok(tree().includes('未能标为已读：500'), 'a quiet notice')
    await view.unmount()
    view = await mount(panel, { locale: 'zh-CN', host: host(), ...onIssues })
    await view.press(row('对账接口'))
    assert.equal(sent.filter((c) => c.name === 'inbox.read').length, 0)
  })

  test('a row opens the detail; status, assignee and comment go to the worker', async () => {
    const ok = (input: { ids: string[] }): Outcome[] => input.ids.map((id) => ({ id, error: null }))
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'issues.update': ok, 'issues.comment': ok, 'issue.openApp': () => ({ ok: true }), 'inbox.read': () => ({ ok: true }), 'inbox.unread': () => ({ ok: true }) }) })
    await view.press(row('回调重试'))
    assert.deepEqual(sent.find((c) => c.name === 'issue.get')!.input, { id: 'hook' })
    assert.deepEqual(sent.find((c) => c.name === 'inbox.read')?.input, { id: 'hook' }, 'an unread row is read on opening')
    const t = tree()
    assert.ok(['【支付改造】回调重试：失败后按指数退避重试，超过上限转人工并通知值班', 'ACME-12'].every((x) => t.includes(`"${x}"`)), 'title, identifier')
    assert.deepEqual([view.valueOf({ label: '状态' }), view.valueOf({ label: '经办人' })], ['in_review', 'agent:a1'], 'status and assignee, shown by their controls')
    assert.ok(view.find({ type: 'Badge', text: '已完成' }), 'the state on its own badge')
    assert.ok(t.includes('"1. 支付回调失败后按指数退避重试，超过 5 次转人工处理。"') && t.includes('"3. 请在预发环境确认值班群能收到带订单号的通知。"'), 'the numbered lines in order')
    const tinted = view.findAll({ type: 'Box' }).filter((b) => b.props.background === 'warning')
    assert.equal(tinted.map((b) => b.text).join(''), '高峰期不会压垮第三方', 'a ==phrase== sits on a highlighter tint')
    assert.ok(view.find({ text: /^方 ?，$/ }), 'the comma after the phrase rides with its last character')
    assert.ok(!t.includes('月底对账时才发现漏单') && !t.includes('验收标准'), 'nothing else from the description')
    assert.ok(!['结论', '子项', '最新'].some((x) => t.includes(`"${x}"`)), 'no section labels')
    assert.ok(view.find(row('退避参数')) && t.includes('"1/2"'), 'sub-issues with progress')
    assert.ok(['重试已加退避', '上限 5 次', '失败转人工'].every((x) => t.includes(`"${x}"`)), 'the newest notification, line by line')
    assert.ok(!t.includes('"3. 对账报表加了重试次数一列，截图在附件里。"'), 'the row notification wins over the newest comment')
    assert.equal(view.valueOf({ label: '状态' }), 'in_review')
    await view.select({ label: '状态' }, 'qa_check')
    await view.select({ label: '经办人' }, 'none')
    await view.type({ label: '评论' }, '看过了')
    await view.press({ text: '发送' })
    await view.press({ label: '应用打开' })
    await view.press({ role: 'button', text: '完成' })
    assert.deepEqual(
      sent.filter((c) => !['issue.get', 'inbox.read'].includes(c.name)).map((c) => [c.name, c.input]),
      [
        ['issues.update', { ids: ['hook'], status: 'qa_check' }],
        ['issues.update', { ids: ['hook'], assignee: '' }],
        ['issues.comment', { ids: ['hook'], text: '看过了' }],
        ['issue.openApp', { id: 'hook' }],
        ['issues.update', { ids: ['hook'], status: 'done' }]
      ]
    )
    assert.equal(view.find({ label: '网页打开' }), null, 'one link, not two')
    assert.equal(view.find({ text: '返回' }), null, 'no text back button')
    await view.press({ role: 'button', text: '‹' })
    assert.ok(view.find(row('支付改造')))
    assert.equal(view.find({ text: '‹' }), null, 'the back control leaves with the detail')
    await view.press(row('回调重试'))
    await view.press({ text: '标为未读' })
    assert.deepEqual(sent.find((c) => c.name === 'inbox.unread')?.input, { id: 'hook' })
    assert.ok(view.find(row('支付改造')), 'back to the inbox')
  })

  test('a detail with no known web address has no links; one from the issues tab has no mark unread', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'issue.get': () => ({ ...DETAIL, webUrl: '' }) }), persisted: { plugin: { openId: 'hook', tab: 'issues' } } })
    await view.settled()
    assert.ok(view.find({ text: 'ACME-12' }))
    assert.deepEqual([view.find({ label: '网页打开' }), view.find({ label: '应用打开' }), view.find({ text: '标为未读' })], [null, null, null])
  })

  test('where the app cannot open, the one link opens the browser; a done issue has no Done button', async () => {
    const state = { ...STATE, canOpenApp: false }
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'state.get': () => state, 'issue.get': () => ({ ...DETAIL, status: 'done' }) }), persisted: { plugin: { openId: 'hook' } } })
    await view.settled()
    assert.equal(view.find({ label: '应用打开' }), null)
    await view.press({ label: '网页打开' })
    assert.deepEqual(view.refusals, [])
    assert.equal(view.find({ role: 'button', text: '完成' }), null)
  })

  test("status names are the server's, built-in keys included", async () => {
    const statuses = STATE.statuses.map((x) => (x.key === 'in_review' ? { ...x, name: 'Ready for review' } : x))
    view = await mount(panel, { locale: 'zh-CN', host: mockHost({ requests: { 'state.get': () => ({ ...STATE, statuses }), 'inbox.get': () => INBOX, 'issues.query': () => LISTING } }), ...onIssues })
    assert.ok(tree().includes('"Ready for review 12"') && !tree().includes('审核中'))
  })

  test("English follows Orca's language, and the worker is told it", async () => {
    let told: unknown = null
    view = await mount(panel, { host: host({ 'locale.set': (input) => ((told = input), { ok: true }), 'inbox.read': () => ({ ok: true }) }) })
    assert.deepEqual(told, { locale: 'en' })
    assert.ok(['"Inbox 2"', '"Issues"', '"All projects"', '"@you"'].every((x) => tree().includes(x)), 'English chrome')
    await view.press(row('回调重试'))
    assert.ok(tree().includes('"Mark unread"') && tree().includes(' min ago"'), 'detail chrome and ages')
    assert.ok(!/[一-鿿]/.test(view.findAll({ type: 'Button' }).map((b) => b.text).join('')), 'no Chinese on a button')
  })

  test('issues tab: every workspace status with its own name and count; query by status, search, filter, grouping', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host(), ...onIssues })
    assert.ok(view.find(row('对账接口')), 'sub-issue nested under its parent')
    assert.ok(tree().includes('4 / 12'))
    assert.ok(tree().includes('"验收 4"') && tree().includes('"In Review 12"'))
    await view.select({ label: '状态' }, 'qa_check')
    await view.toggle({ text: '经办人' })
    await view.toggle({ label: 'Builder' })
    await view.select({ label: '分组' }, 'label')
    await view.settled()
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(queries().at(-1), { status: 'qa_check', text: '', filters: { assignee: ['agent:a1'] }, groupBy: 'label' })
    assert.ok(view.find({ text: '经办人（1）' }))
  })

  test('board: every status as a group with its count, filters shared with the issues tab', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'board.query': log('board.query', () => BOARD) }), persisted: { plugin: { tab: 'board' } } })
    assert.ok(tree().includes('"Todo 1"') && tree().includes('"In Review 2"'), 'groups in catalog order, each with its count')
    assert.ok(view.find(row('对账接口')), 'rows like the inbox; a child nests under its parent')
    await view.press(row('对账接口'))
    assert.deepEqual(sent.find((c) => c.name === 'issue.get')!.input, { id: 'b2' })
    await view.press({ text: '‹' })
    await view.toggle({ text: '经办人' })
    await view.toggle({ label: 'Builder' })
    await view.settled()
    assert.deepEqual(sent.filter((c) => c.name === 'board.query').at(-1)!.input, { text: '', filters: { assignee: ['agent:a1'] } })
    await view.type({ label: '搜索' }, '分页')
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(sent.filter((c) => c.name === 'board.query').at(-1)!.input, { text: '分页', filters: { assignee: ['agent:a1'] } }, 'the shared search drives the board too')
  })

  test('batch: pick rows, confirm, per-issue outcome; a new query drops the selection', async () => {
    let asked: unknown = null
    view = await mount(panel, { locale: 'zh-CN', 
      host: host({
        'issues.update': (input) => {
          asked = input
          return [
            { id: 'i1', error: null },
            { id: 'i3', error: '422 invalid status' }
          ]
        }
      }),
      ...onIssues
    })
    await view.press({ text: '批量' })
    await view.toggle({ label: '结算服务' })
    await view.type({ label: '搜索' }, 'retry')
    assert.ok(view.find({ text: '0 项' }), 'searching cleared the selection')
    await view.type({ label: '搜索' }, '')
    await view.toggle({ label: '结算服务' })
    await view.toggle({ label: '深色主题下表格分隔线对比度不足，需要换成主题自带的颜色' })
    await view.select({ label: '操作' }, 'status:done')
    await view.press({ text: '下一步' })
    assert.ok(tree().includes('2 项将设为「Done」'))
    assert.equal(asked, null, 'nothing is written before confirming')
    await view.press({ text: '确认（2）' })
    assert.deepEqual(asked, { ids: ['i1', 'i3'], status: 'done' })
    assert.ok(tree().includes('完成 1，失败 1'))
    assert.ok(tree().includes('深色主题下表格分隔线对比度不足，需要换成主题自带的颜色：422 invalid status'))
    await view.press({ text: '选中失败项' })
    await view.select({ label: '操作' }, 'comment')
    await view.type({ label: '批量评论' }, '请复查')
    await view.press({ text: '下一步' })
    assert.ok(tree().includes('可能让这 1 项的经办智能体各开始一次运行'), 'the confirmation says a comment can start runs')
  })

  test('the issue open before a reload comes back once connected, with no error while connecting', async () => {
    let state: State = { ...STATE, conn: 'connecting' }
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'state.get': () => state, 'issue.get': () => (state.conn === 'ok' ? DETAIL : Promise.reject(new Error('未连接 Multica'))) }), persisted: { plugin: { openId: 'hook' } } })
    assert.ok(!tree().includes('未连接 Multica'))
    state = { ...STATE, conn: 'ok' }
    await view.post('state', state)
    await view.settled()
    assert.ok(tree().includes('ACME-12'))
  })

  test('an empty inbox shows its empty state and no filter bar', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'inbox.get': () => ({ sections: [], total: 0, error: null }) }) })
    assert.ok(view.find({ type: 'EmptyState', label: '收件箱为空' }))
    assert.equal(view.find({ label: '项目' }), null)
  })

  test('a token the server rejects is named on top of the tabs', async () => {
    view = await mount(panel, { locale: 'zh-CN', host: host({ 'state.get': () => ({ ...STATE, conn: 'auth', message: '401 invalid token' }) }) })
    assert.ok(tree().includes('token 无效'))
  })
})
