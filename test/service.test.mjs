import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createApp } from '../src/app.mjs'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'

const postings = JSON.parse(readFileSync(new URL('../fixtures/postings.json', import.meta.url), 'utf8'))

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

test('互换调岗全流程：承诺、到离岗、补助、差额处理与隐私边界', async t => {
  const contract = await loadPartnerContract()
  const partnerServer = createPartner(contract)
  const partnerBase = await listen(partnerServer)
  t.after(() => new Promise(resolve => partnerServer.close(resolve)))

  const { server } = createApp({ postings, partnerBase })
  const base = await listen(server)
  t.after(() => new Promise(resolve => server.close(resolve)))

  const office = { 'x-role': 'office' }
  const asStation = station => ({ 'x-role': 'station', 'x-station': station })
  const asVolunteer = id => ({ 'x-role': 'volunteer', 'x-actor': id })

  async function api(method, path, body, headers = office) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }

  // 1. 项目办受理互换申请（一人 C01->C12，一人 C12->C01，相互依赖）
  const created = await api('POST', '/office/moves', { ref: 'MV9', kind: 'swap', people: ['V1', 'V2'], posts: ['C01', 'C12'], aim: '2026-12-28' })
  assert.equal(created.status, 201)
  assert.equal(created.body.move.state, 'collecting')
  assert.deepEqual(
    created.body.move.legs.map(l => [l.volunteer, l.from.post, l.to.post]),
    [['V1', 'C01', 'C12'], ['V2', 'C12', 'C01']],
  )

  // 2. 接收站核岗核床后发出到期承诺；BA1 走本地台账，BB8 走宿管接口
  const oxa = await api('POST', '/stations/XA/offers', { ref: 'OXA', move: 'MV9', post: 'C01', volunteer: 'V2', bed: 'BA1', expires: '2026-12-29' }, asStation('XA'))
  assert.equal(oxa.status, 201)
  assert.equal(oxa.body.offer.bedCheck, 'local')
  const oxb = await api('POST', '/stations/XB/offers', { ref: 'OXB', move: 'MV9', post: 'C12', volunteer: 'V1', bed: 'BB8', expires: '2026-12-29' }, asStation('XB'))
  assert.equal(oxb.status, 201)
  assert.equal(oxb.body.offer.bedCheck, 'partner')

  // 3. 关键承诺齐备后自动向两人确认；确认后不可自行撤回
  const confirmed = await api('GET', '/office/moves/MV9')
  assert.equal(confirmed.body.move.state, 'confirmed')
  const v1 = await api('GET', '/volunteers/V1/status', undefined, asVolunteer('V1'))
  assert.equal(v1.body.move.canWithdraw, false)
  assert.match(v1.body.move.nextStep, /XB 站 C12 岗报到/)
  const late = await api('POST', '/volunteers/V1/withdraw', { move: 'MV9' }, asVolunteer('V1'))
  assert.equal(late.status, 409)

  // 4. 先收到第二份（到岗），离岗未见仍可登记，待核区间对项目办可见
  const arrived = await api('POST', '/stations/XB/arrivals', { ref: 'AXB', move: 'MV9', person: 'V1', on: '2026-12-29' }, asStation('XB'))
  assert.equal(arrived.status, 201)
  assert.equal(arrived.body.travel.phase, 'pending-verification')
  const pending = await api('GET', '/office/pending')
  assert.deepEqual(pending.body.pendingVerification.map(p => [p.person, p.needProofFrom]), [['V1', 'XA']])

  // 5. 离岗回报与到岗矛盾：标明更正方，未定期间只发无争议部分
  const departed = await api('POST', '/stations/XA/departures', { ref: 'DXA', move: 'MV9', person: 'V1', on: '2026-12-30' }, asStation('XA'))
  assert.equal(departed.body.travel.phase, 'disputed')
  const disputes = await api('GET', '/office/pending')
  assert.deepEqual(disputes.body.disputes[0].correctionNeededFrom.map(c => c.station), ['XA', 'XB'])
  const during = await api('GET', '/office/subsidies/V1/2026-12')
  assert.equal(during.body.payableServiceFen, 195000)
  assert.equal(during.body.disputed.days, 1)

  // 6. 原上报站更正：重叠变为两天途中，项目办保障
  const corrected = await api('POST', '/stations/XA/corrections', { ref: 'DXA2', supersedes: 'DXA', move: 'MV9', person: 'V1', on: '2026-12-27' }, asStation('XA'))
  assert.equal(corrected.body.travel.phase, 'reconciled')
  const after = await api('GET', '/office/subsidies/V1/2026-12')
  assert.equal(after.body.payableServiceFen, 188500)
  assert.equal(after.body.transit.fen, 13000)

  // 7. 票据按原行程核对，交通费与服务补助分列
  const ticket = await api('POST', '/volunteers/V1/tickets', { ref: 'TK1', from: 'XA', to: 'XB', on: '2026-12-27', amountFen: 19200, currency: 'CNY' }, asVolunteer('V1'))
  assert.equal(ticket.body.ticket.status, 'verified')

  // 8. 已核定月份到账后发现两站都有申报：保留旧凭条，按实付出具差额
  const settled = await api('POST', '/office/settlements', { person: 'V1', yearMonth: '2026-12' })
  assert.equal(settled.status, 201)
  assert.equal(settled.body.settlement.keptReceipt, 'FY8')
  assert.equal(settled.body.settlement.postedServiceFen, 195000)
  assert.equal(settled.body.settlement.actualTotalFen, 201500)
  assert.equal(settled.body.settlement.differenceFen, 6500)
  assert.equal(settled.body.settlement.direction, '补发')
  assert.deepEqual(settled.body.settlement.travel, { postedFen: 19200, verifiedTicketsFen: { CNY: 19200 } })
  // 差额不会重复出具
  const again = await api('POST', '/office/settlements', { person: 'V1', yearMonth: '2026-12' })
  assert.equal(again.body.settlement.differenceFen, 0)

  // 9. 站点只能看本站的安排：释放日期、拟接任、需补证明；看不到个人票据
  const scheduleXA = await api('GET', '/stations/XA/schedule', undefined, asStation('XA'))
  assert.equal(scheduleXA.status, 200)
  const c01 = scheduleXA.body.posts.find(p => p.post === 'C01')
  assert.equal(c01.release.date, '2026-12-27')
  assert.equal(c01.incoming[0].volunteer, 'V2')
  assert.ok(!JSON.stringify(scheduleXA.body).includes('amountFen'))
  const cross = await api('GET', '/stations/XA/schedule', undefined, asStation('XB'))
  assert.equal(cross.status, 403)
  const ticketsAsStation = await api('GET', '/volunteers/V1/tickets', undefined, asStation('XB'))
  assert.equal(ticketsAsStation.status, 403)
  const otherVolunteer = await api('GET', '/volunteers/V1/tickets', undefined, asVolunteer('V2'))
  assert.equal(otherVolunteer.status, 403)

  // 10. 宿管撤回床位（第二次查询 BB8 返回维护）：承诺失效，项目办重新协调
  const revalidated = await api('POST', '/office/moves/MV9/revalidate')
  assert.equal(revalidated.body.move.state, 'recoordinating')
  const v1Reco = await api('GET', '/volunteers/V1/status', undefined, asVolunteer('V1'))
  assert.match(v1Reco.body.move.nextStep, /重新协调/)

  // 11. 另一床位 BB9 就绪也不能替换已知情同意的范围，须项目办重新确认
  await api('POST', '/stations/XB/housing/BB9', { status: 'ready' }, asStation('XB'))
  const ob2 = await api('POST', '/stations/XB/offers', { ref: 'OXB2', move: 'MV9', post: 'C12', volunteer: 'V1', bed: 'BB9', expires: '2026-12-30' }, asStation('XB'))
  assert.equal(ob2.status, 201)
  const awaiting = await api('GET', '/office/moves/MV9')
  assert.equal(awaiting.body.move.state, 'awaiting-reconfirm')
  const reconfirmed = await api('POST', '/office/moves/MV9/confirm')
  assert.equal(reconfirmed.body.move.state, 'confirmed')

  // 12. 一方失去岗位条件：承诺失效，另一方不会被默认为仍同意单人调动
  const skills = await api('POST', '/office/people/V2/skills', { skills: ['language-b'] })
  assert.equal(skills.status, 200)
  const afterSkills = await api('GET', '/office/moves/MV9')
  assert.equal(afterSkills.body.move.state, 'recoordinating')
  assert.equal(afterSkills.body.move.kind, 'swap')
  const v1Final = await api('GET', '/volunteers/V1/status', undefined, asVolunteer('V1'))
  assert.match(v1Final.body.move.nextStep, /重新协调/)
})
