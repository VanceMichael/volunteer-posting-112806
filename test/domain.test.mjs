import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  activeMoveOf,
  addTicket,
  confirmMove,
  correctReport,
  createMove,
  createState,
  issueOffer,
  mustMove,
  releasePost,
  reportConfirmation,
  setLocalHousing,
  subsidyForMonth,
  updateSkills,
  volunteerView,
  withdrawMove,
  withdrawOffer,
} from '../src/domain.mjs'

const postings = JSON.parse(readFileSync(new URL('../fixtures/postings.json', import.meta.url), 'utf8'))

// 离线对接方：床位一律查无（走本地台账），凭条一律没有
const ctx = { partner: { housing: async () => null, payment: async () => null } }

const makeState = (now = '2026-11-28') => createState(postings, { now: () => now })

async function confirmedSwap(state, ref = 'MV1') {
  createMove(state, { ref, kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  await issueOffer(state, ctx, { ref: 'OA', move: ref, post: 'C01', volunteer: 'V2', bed: 'BA1', expires: '2026-12-29', station: 'XA' })
  await issueOffer(state, ctx, { ref: 'OB', move: ref, post: 'C12', volunteer: 'V1', bed: 'BB8', expires: '2026-12-29', station: 'XB' })
  return mustMove(state, ref)
}

test('建单：单人跨站调动与两人互换', () => {
  const state = makeState()
  const single = createMove(state, { kind: 'transfer', person: 'V1', toPost: 'C12', aim: '2026-12-28' })
  assert.equal(single.move.legs.length, 1)
  assert.deepEqual(
    single.move.legs.map(l => [l.volunteer, l.fromPost, l.fromStation, l.toPost, l.toStation]),
    [['V1', 'C01', 'XA', 'C12', 'XB']],
  )
  // 同站调动被拒绝
  assert.throws(() => createMove(state, { kind: 'transfer', person: 'V2', toPost: 'C12', aim: '2026-12-28' }), /跨服务站/)
  // 已有进行中申请的人不能重复申请
  assert.throws(() => createMove(state, { kind: 'transfer', person: 'V1', toPost: 'C12', aim: '2026-12-29' }), /进行中/)
})

test('互换：两人岗位互为原岗与目标岗，否则拒绝', () => {
  const state = makeState()
  const { move } = createMove(state, { ref: 'MV9', kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  assert.deepEqual(
    move.legs.map(l => [l.volunteer, l.fromPost, l.toPost]),
    [['V1', 'C01', 'C12'], ['V2', 'C12', 'C01']],
  )
  const other = makeState()
  other.positions.set('C99', { id: 'C99', station: 'XZ', need: 'language-a', bed: 'BZ1', filled: null })
  assert.throws(
    () => createMove(other, { kind: 'swap', legs: [{ volunteer: 'V1', toPost: 'C12' }, { volunteer: 'V2', toPost: 'C99' }], aim: '2026-12-28' }),
    /互为原岗/,
  )
})

test('承诺齐备前可撤回，互换整体作废，另一方不被默认为仍同意单人调动', async () => {
  const state = makeState()
  createMove(state, { ref: 'MV1', kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  await issueOffer(state, ctx, { ref: 'OA', move: 'MV1', post: 'C01', volunteer: 'V2', bed: 'BA1', expires: '2026-12-29', station: 'XA' })
  // 只有一份承诺，仍未齐备，可以撤回
  assert.equal(volunteerView(state, 'V1').move.canWithdraw, true)
  withdrawMove(state, 'MV1', 'V1')
  const other = volunteerView(state, 'V2')
  assert.equal(other.move.state, 'withdrawn')
  assert.match(other.move.nextStep, /不转为单人调动/)
  assert.equal(activeMoveOf(state, 'V2'), null)
  // 另一方如需单人调动只能重新申请
  const again = createMove(state, { kind: 'transfer', person: 'V2', toPost: 'C01', aim: '2026-12-28' })
  assert.equal(again.move.kind, 'transfer')
})

test('承诺齐备后自动向两人确认，确认后不可自行撤回', async () => {
  const state = makeState()
  const move = await confirmedSwap(state)
  assert.equal(move.state, 'confirmed')
  const view = volunteerView(state, 'V1')
  assert.equal(view.move.canWithdraw, false)
  assert.match(view.move.nextStep, /XB 站 C12 岗报到/)
  assert.throws(() => withdrawMove(state, 'MV1', 'V1'), /不能自行撤回/)
})

test('接收站核对岗位资格：资格不符的承诺被拒绝', async () => {
  const state = makeState()
  createMove(state, { ref: 'MV1', kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  updateSkills(state, 'V1', ['language-a']) // V1 不再具备 C12 要求的 language-b
  await assert.rejects(
    issueOffer(state, ctx, { ref: 'OB', move: 'MV1', post: 'C12', volunteer: 'V1', bed: 'BB8', expires: '2026-12-29', station: 'XB' }),
    /不具备岗位/,
  )
})

test('失去岗位条件或承诺到期：承诺失效，进入重新协调', async () => {
  let today = '2026-11-28'
  const state = createState(postings, { now: () => today })
  await confirmedSwap(state)
  // 一方失去岗位条件
  updateSkills(state, 'V2', ['language-b'])
  let move = mustMove(state, 'MV1')
  assert.equal(move.state, 'recoordinating')
  assert.equal(move.offers.find(o => o.ref === 'OA').state, 'lapsed')
  // 恢复资格并按原范围重新承诺，自动再确认
  updateSkills(state, 'V2', ['language-a', 'language-b'])
  await issueOffer(state, ctx, { ref: 'OA2', move: 'MV1', post: 'C01', volunteer: 'V2', bed: 'BA1', expires: '2026-12-29', station: 'XA' })
  assert.equal(mustMove(state, 'MV1').state, 'confirmed')
  // 承诺到期失效
  today = '2026-12-30'
  move = mustMove(state, 'MV1')
  assert.equal(move.state, 'recoordinating')
  assert.ok(move.offers.every(o => o.state !== 'issued'))
})

test('另一床位的就绪不能替换已知情同意的范围，须项目办重新确认', async () => {
  const state = makeState()
  await confirmedSwap(state)
  // 原承诺被接收站撤回，项目办协调到另一床位 BB9
  withdrawOffer(state, 'OB', 'XB')
  assert.equal(mustMove(state, 'MV1').state, 'recoordinating')
  setLocalHousing(state, 'XB', 'BB9', 'ready')
  await issueOffer(state, ctx, { ref: 'OB2', move: 'MV1', post: 'C12', volunteer: 'V1', bed: 'BB9', expires: '2026-12-29', station: 'XB' })
  // 承诺虽齐备，但床位与已确认范围不一致：不自动替换
  assert.equal(mustMove(state, 'MV1').state, 'awaiting-reconfirm')
  const { move, changed } = confirmMove(state, 'MV1')
  assert.equal(changed, true)
  assert.equal(move.state, 'confirmed')
  assert.ok(move.confirmedScope.some(s => s.volunteer === 'V1' && s.bed === 'BB9'))
})

test('到岗可先于离岗登记，待核区间对项目办可见；矛盾时标明更正方并暂扣争议日', async () => {
  const state = makeState()
  await confirmedSwap(state)
  // 先收到第二份（到岗），离岗未见仍可登记
  const arrived = reportConfirmation(state, { ref: 'AXB', move: 'MV1', person: 'V1', kind: 'arrival', site: 'XB', on: '2026-12-29', station: 'XB' })
  assert.equal(arrived.travel.phase, 'pending-verification')
  assert.equal(arrived.travel.needProofFrom, 'XA')
  // 离岗日期晚于到岗日期：两边回报矛盾
  const departed = reportConfirmation(state, { ref: 'DXA', move: 'MV1', person: 'V1', kind: 'departure', site: 'XA', on: '2026-12-30', station: 'XA' })
  assert.equal(departed.travel.phase, 'disputed')
  assert.deepEqual(departed.travel.correctionNeededFrom.map(c => c.station), ['XA', 'XB'])
  // 未定期间只发无争议部分：12-29 争议暂扣，实发 30 天
  const during = subsidyForMonth(state, 'V1', '2026-12')
  assert.equal(during.payableServiceFen, 195000)
  assert.deepEqual(during.disputed, { days: 1, withheldFen: 6500 })
  // 原上报站更正离岗日期：重叠变为两天途中间隔
  const corrected = correctReport(state, { ref: 'DXA2', supersedes: 'DXA', move: 'MV1', person: 'V1', on: '2026-12-27', station: 'XA' })
  assert.equal(corrected.travel.phase, 'reconciled')
  assert.deepEqual(corrected.travel.transit, { from: '2026-12-27', to: '2026-12-29', days: 2, guaranteedDays: 2 })
  const after = subsidyForMonth(state, 'V1', '2026-12')
  assert.equal(after.payableServiceFen, 188500) // XA 26 天 + XB 3 天
  assert.equal(after.transit.fen, 13000) // 途中两天走项目办保障
  assert.equal(after.disputed.days, 0)
})

test('交接期保护：新站未签到不得清除派值或住宿', async () => {
  const state = makeState()
  await confirmedSwap(state)
  assert.throws(() => releasePost(state, 'C01', 'XA'), /交接期/)
  reportConfirmation(state, { move: 'MV1', person: 'V1', kind: 'departure', site: 'XA', on: '2026-12-27', station: 'XA' })
  assert.throws(() => releasePost(state, 'C01', 'XA'), /交接期/)
  reportConfirmation(state, { move: 'MV1', person: 'V1', kind: 'arrival', site: 'XB', on: '2026-12-29', station: 'XB' })
  const released = releasePost(state, 'C01', 'XA')
  assert.deepEqual(released, { released: true, releaseDate: '2026-12-27' })
})

test('票据按原行程核对，岗位失效不改变口径，也不自动报销给另一人', () => {
  const state = makeState()
  createMove(state, { ref: 'MV1', kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  const own = addTicket(state, { person: 'V1', from: 'XA', to: 'XB', on: '2026-12-27', amountFen: 19200, currency: 'CNY' })
  assert.equal(own.ticket.status, 'verified')
  assert.equal(own.ticket.matchedMove, 'MV1')
  // 另一人拿同一行程的票据不能核验通过（V2 的行程是 XB->XA）
  const other = addTicket(state, { person: 'V2', from: 'XA', to: 'XB', on: '2026-12-27', amountFen: 19200, currency: 'CNY' })
  assert.equal(other.ticket.status, 'pending-review')
  // 申请撤回（岗位失效）后，已产生的票据仍按原行程核对
  withdrawMove(state, 'MV1', 'V1')
  const late = addTicket(state, { person: 'V1', from: 'XA', to: 'XB', on: '2026-12-26', amountFen: 3000, currency: 'CNY' })
  assert.equal(late.ticket.status, 'verified')
})

test('无调动月份：全月归属原岗所在站', () => {
  const state = makeState()
  const nov = subsidyForMonth(state, 'V1', '2026-11')
  assert.deepEqual(nov.service, [{ station: 'XA', days: 30, fen: 195000 }])
  assert.equal(nov.transit.days, 0)
})
