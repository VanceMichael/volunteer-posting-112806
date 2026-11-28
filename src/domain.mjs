import { cmpDay, daysOfMonth, diffDays, parseDay } from './dates.mjs'

export class DomainError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'DomainError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function fail(status, code, message, details) {
  throw new DomainError(status, code, message, details)
}

function checkDay(value, field) {
  try {
    parseDay(value)
  } catch {
    fail(400, 'bad-date', `日期须为 YYYY-MM-DD：${field}`)
  }
  return value
}

function checkMonth(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value ?? '')) fail(400, 'bad-month', `月份须为 YYYY-MM：${value}`)
  return value
}

// ---- 政策口径 ----

export const DEFAULT_POLICY = { serviceDayFen: 6500, transitDayFen: 6500, guaranteedTransitDays: 2 }

const CN_NUM = new Map([['一', 1], ['二', 2], ['两', 2], ['三', 3], ['四', 4], ['五', 5], ['六', 6], ['七', 7], ['八', 8], ['九', 9], ['十', 10]])

// 从业务资料的政策文字解析补助口径，解析不到时用默认值
export function parsePolicy(text = '') {
  const policy = { ...DEFAULT_POLICY }
  const fen = /每日\s*(\d+)\s*分/.exec(text)
  if (fen) {
    policy.serviceDayFen = Number(fen[1])
    policy.transitDayFen = Number(fen[1])
  }
  const days = /前\s*([一二两三四五六七八九十]|\d+)\s*天/.exec(text)
  if (days) policy.guaranteedTransitDays = CN_NUM.get(days[1]) ?? Number(days[1])
  return policy
}

// ---- 状态 ----

export function createState(postings, options = {}) {
  const state = {
    now: options.now ?? (() => new Date().toISOString().slice(0, 10)),
    policy: parsePolicy(postings.policy),
    positions: new Map(),
    people: new Map(),
    beds: new Map(),
    moves: new Map(),
    tickets: new Map(),
    settlements: [],
    events: [],
    seq: { move: 0, offer: 0, report: 0, ticket: 0 },
  }
  for (const position of postings.positions ?? []) {
    state.positions.set(position.id, { ...position })
    if (!state.beds.has(position.bed)) {
      state.beds.set(position.bed, { id: position.bed, station: position.station, localStatus: 'ready' })
    }
  }
  for (const person of postings.people ?? []) {
    state.people.set(person.id, { id: person.id, skills: [...(person.skills ?? [])] })
  }
  return state
}

export function logEvent(state, type, detail = {}) {
  const event = { seq: state.events.length + 1, at: state.now(), type, ...detail }
  state.events.push(event)
  return event
}

// ---- 内部查询 ----

const postOf = (state, person) => [...state.positions.values()].find(p => p.filled === person) ?? null

const ACTIVE_STATES = ['collecting', 'confirmed', 'recoordinating', 'awaiting-reconfirm']

export function activeMoveOf(state, person) {
  for (const move of state.moves.values()) {
    if (!ACTIVE_STATES.includes(move.state)) continue
    if (move.legs.some(leg => leg.volunteer === person)) return move
  }
  return null
}

function lastMoveOf(state, person) {
  const all = [...state.moves.values()].filter(m => m.legs.some(l => l.volunteer === person))
  return all.at(-1) ?? null
}

export function mustMove(state, ref) {
  const move = state.moves.get(ref)
  if (!move) fail(404, 'move-not-found', `调岗申请不存在：${ref}`)
  return refreshMove(state, move)
}

// ---- 调岗申请 ----

export function createMove(state, input) {
  const kind = input.kind
  if (!['transfer', 'swap'].includes(kind)) fail(400, 'bad-kind', '申请类型须为 transfer（单人跨站调动）或 swap（两人互换）')
  checkDay(input.aim, 'aim')
  if (cmpDay(input.aim, state.now()) < 0) fail(400, 'bad-aim', '拟入岗日期不能早于今天')
  if (input.ref && state.moves.has(input.ref)) return { move: state.moves.get(input.ref), created: false }

  let legs
  if (Array.isArray(input.legs) && input.legs.length > 0) {
    legs = input.legs.map(leg => ({ volunteer: leg.volunteer, toPost: leg.toPost }))
  } else if (kind === 'swap' && Array.isArray(input.people) && Array.isArray(input.posts)) {
    legs = input.people.map(person => {
      const current = postOf(state, person)
      const target = input.posts.find(id => id !== current?.id)
      return { volunteer: person, toPost: target }
    })
  } else if (kind === 'transfer' && input.person && input.toPost) {
    legs = [{ volunteer: input.person, toPost: input.toPost }]
  } else {
    fail(400, 'bad-legs', '请给出调动明细（legs，或互换的 people+posts，或单人的 person+toPost）')
  }

  const enriched = legs.map(leg => {
    if (!state.people.has(leg.volunteer)) fail(404, 'no-person', `志愿者不存在：${leg.volunteer}`)
    const from = postOf(state, leg.volunteer) ?? fail(409, 'no-post', `${leg.volunteer} 当前无在岗岗位`)
    const to = state.positions.get(leg.toPost) ?? fail(404, 'no-post', `目标岗位不存在：${leg.toPost}`)
    if (to.station === from.station) fail(409, 'same-station', '调岗须跨服务站')
    if (activeMoveOf(state, leg.volunteer)) fail(409, 'move-in-flight', `${leg.volunteer} 已有进行中的调动申请`)
    return {
      volunteer: leg.volunteer,
      fromPost: from.id, fromStation: from.station,
      toPost: to.id, toStation: to.station,
      reports: [], verified: null,
    }
  })

  if (kind === 'swap') {
    if (enriched.length !== 2) fail(400, 'bad-swap', '互换须恰好两人')
    const [a, b] = enriched
    if (!(a.fromPost === b.toPost && b.fromPost === a.toPost)) fail(409, 'not-mutual', '互换申请须互为原岗与目标岗')
  } else if (enriched.length !== 1) {
    fail(400, 'bad-transfer', '单人调动须恰好一段行程')
  }

  const ref = input.ref ?? `MV${String(++state.seq.move).padStart(3, '0')}`
  const move = {
    ref, kind, aim: input.aim, legs: enriched, offers: [],
    state: 'collecting', confirmedScope: null, withdrawnBy: null, createdAt: state.now(),
  }
  state.moves.set(ref, move)
  logEvent(state, 'move-created', { move: ref, kind, aim: input.aim, legs: enriched.map(l => `${l.volunteer}:${l.fromPost}->${l.toPost}`) })
  return { move, created: true }
}

// ---- 接收承诺 ----

export async function issueOffer(state, ctx, input) {
  const move = mustMove(state, input.move)
  if (!['collecting', 'recoordinating', 'awaiting-reconfirm'].includes(move.state)) {
    fail(409, 'not-collecting', `申请当前状态（${move.state}）不再接收新的接收承诺`)
  }
  if (input.ref && move.offers.some(o => o.ref === input.ref)) {
    return { offer: move.offers.find(o => o.ref === input.ref), created: false }
  }
  const post = state.positions.get(input.post) ?? fail(404, 'no-post', `岗位不存在：${input.post}`)
  if (post.station !== input.station) fail(403, 'wrong-station', '接收承诺须由岗位所在站发出')
  const leg = move.legs.find(l => l.volunteer === input.volunteer && l.toPost === post.id)
  if (!leg) fail(409, 'off-scope', '承诺须对应申请中的岗位与志愿者')
  const person = state.people.get(leg.volunteer)
  if (!person.skills.includes(post.need)) fail(409, 'unqualified', `${leg.volunteer} 不具备岗位 ${post.id} 要求的 ${post.need}`)
  const bed = state.beds.get(input.bed)
  if (!bed || bed.station !== post.station) fail(409, 'bed-not-here', '承诺床位须属于接收站')
  checkDay(input.expires, 'expires')
  if (cmpDay(input.expires, state.now()) < 0) fail(400, 'expired', '承诺有效期已过')
  const check = await checkBedForPeriod(state, ctx, input.bed, move.aim, leg.volunteer)
  if (!check.ok) fail(409, 'bed-unavailable', `拟入岗时段床位不可用：${check.reason}`, check)
  const ref = input.ref ?? `OF${String(++state.seq.offer).padStart(3, '0')}`
  const offer = {
    ref, move: move.ref, leg: leg.volunteer, post: post.id, bed: input.bed,
    expires: input.expires, state: 'issued', bedCheck: check.source, issuedAt: state.now(),
  }
  move.offers.push(offer)
  logEvent(state, 'offer-issued', { move: move.ref, offer: ref, post: post.id, volunteer: leg.volunteer, bed: input.bed, expires: input.expires, bedCheck: check.source })
  refreshMove(state, move)
  return { offer, created: true }
}

// 拟入岗时段床位核对：现住户须在该时段前有计划释放；宿管接口为准，本地台账兜底
async function checkBedForPeriod(state, ctx, bedId, aim, incoming) {
  const bed = state.beds.get(bedId)
  const holderPost = [...state.positions.values()].find(p => p.bed === bedId && p.filled)
  if (holderPost && holderPost.filled !== incoming) {
    const occupantMove = activeMoveOf(state, holderPost.filled)
    const leg = occupantMove?.legs.find(l => l.volunteer === holderPost.filled)
    const eff = leg ? effectiveDates(leg) : {}
    const plannedRelease = eff.dep ?? occupantMove?.aim ?? null
    if (!plannedRelease || cmpDay(plannedRelease, aim) > 0) {
      return { ok: false, reason: `床位 ${bedId} 在拟入岗时段仍被 ${holderPost.filled} 占用`, occupant: holderPost.filled, plannedRelease }
    }
  }
  const remote = await ctx.partner.housing(bedId)
  if (remote) {
    if (!remote.available) return { ok: false, reason: `宿管确认不可用（${remote.reason ?? '已撤回'}）`, source: 'partner' }
    return { ok: true, source: 'partner', hold: remote.hold ?? null }
  }
  if (bed.localStatus !== 'ready') return { ok: false, reason: '本地台账登记为维护中', source: 'local' }
  return { ok: true, source: 'local' }
}

// ---- 承诺齐备与知情同意范围 ----

function activeOfferFor(move, leg) {
  return move.offers.find(o => o.leg === leg.volunteer && o.post === leg.toPost && o.state === 'issued') ?? null
}

// 申请时各方知情的范围：目标岗位及其默认床位
export function expectedScope(state, move) {
  return move.legs.map(leg => ({ volunteer: leg.volunteer, post: leg.toPost, bed: state.positions.get(leg.toPost)?.bed }))
}

function currentScope(move) {
  return move.legs.map(leg => {
    const offer = activeOfferFor(move, leg)
    return { volunteer: leg.volunteer, post: leg.toPost, bed: offer?.bed }
  })
}

const scopeKey = scope => JSON.stringify(scope.map(s => [s.volunteer, s.post, s.bed]).sort())

export function refreshMove(state, move) {
  if (['withdrawn', 'completed'].includes(move.state)) return move
  const today = state.now()
  for (const offer of move.offers) {
    if (offer.state !== 'issued') continue
    if (cmpDay(offer.expires, today) < 0) {
      offer.state = 'lapsed'
      offer.lapseReason = 'expired'
      logEvent(state, 'offer-lapsed', { move: move.ref, offer: offer.ref, reason: 'expired' })
      continue
    }
    const post = state.positions.get(offer.post)
    const person = state.people.get(offer.leg)
    if (!post || !person?.skills.includes(post.need)) {
      offer.state = 'lapsed'
      offer.lapseReason = 'qualification'
      logEvent(state, 'offer-lapsed', { move: move.ref, offer: offer.ref, reason: 'qualification' })
    }
  }
  const covered = move.legs.every(leg => activeOfferFor(move, leg))
  if (covered) {
    const scope = currentScope(move)
    const baseline = move.confirmedScope ?? expectedScope(state, move)
    if (scopeKey(scope) === scopeKey(baseline)) {
      if (move.state !== 'confirmed') {
        move.state = 'confirmed'
        move.confirmedScope = scope
        logEvent(state, 'move-confirmed', { move: move.ref, scope })
      }
    } else if (move.state !== 'awaiting-reconfirm') {
      // 承诺齐备但与已知情同意的范围不一致（如换了床位）：不自动替换，待项目办重新确认
      move.state = 'awaiting-reconfirm'
      logEvent(state, 'move-scope-changed', { move: move.ref, from: baseline, to: scope })
    }
  } else if (move.state === 'confirmed' || move.state === 'awaiting-reconfirm') {
    move.state = 'recoordinating'
    logEvent(state, 'move-recoordinating', { move: move.ref })
  }
  return move
}

// 项目办对变更后的范围做明示确认
export function confirmMove(state, ref) {
  const move = mustMove(state, ref)
  if (move.state === 'confirmed') return { move, changed: false }
  if (move.state !== 'awaiting-reconfirm') fail(409, 'not-awaiting', '承诺未齐备或范围无变更，无需重新确认')
  move.confirmedScope = currentScope(move)
  move.state = 'confirmed'
  logEvent(state, 'move-reconfirmed', { move: ref, scope: move.confirmedScope })
  return { move, changed: true }
}

export const WITHDRAWABLE = ['collecting', 'recoordinating', 'awaiting-reconfirm']

// 任一方在承诺达成前退出：整个申请作废，另一方不会被默认为仍同意单人调动
export function withdrawMove(state, ref, person) {
  const move = mustMove(state, ref)
  if (!move.legs.some(l => l.volunteer === person)) fail(403, 'not-party', '只有申请当事人可以撤回')
  if (!WITHDRAWABLE.includes(move.state)) fail(409, 'cannot-withdraw', '承诺已齐备并确认，暂不能自行撤回，请联系项目办')
  move.state = 'withdrawn'
  move.withdrawnBy = person
  for (const offer of move.offers) if (offer.state === 'issued') offer.state = 'withdrawn'
  logEvent(state, 'move-withdrawn', { move: ref, by: person, kind: move.kind })
  return move
}

export function withdrawOffer(state, offerRef, station) {
  for (const move of state.moves.values()) {
    const offer = move.offers.find(o => o.ref === offerRef)
    if (!offer) continue
    const post = state.positions.get(offer.post)
    if (post.station !== station) fail(403, 'wrong-station', '只能撤回本站发出的承诺')
    if (offer.state !== 'issued') fail(409, 'not-issued', '承诺不在有效状态')
    offer.state = 'withdrawn'
    logEvent(state, 'offer-withdrawn', { move: move.ref, offer: offerRef })
    refreshMove(state, move)
    return offer
  }
  fail(404, 'no-offer', `承诺不存在：${offerRef}`)
}

// 项目办重新协调前的核对：宿管撤回的床位使对应承诺失效
export async function revalidateMove(state, ctx, ref) {
  const move = mustMove(state, ref)
  for (const offer of move.offers) {
    if (offer.state !== 'issued') continue
    const remote = await ctx.partner.housing(offer.bed)
    if (remote && !remote.available) {
      offer.state = 'lapsed'
      offer.lapseReason = remote.reason ?? 'housing-withdrawn'
      logEvent(state, 'offer-lapsed', { move: ref, offer: offer.ref, reason: offer.lapseReason })
    }
  }
  refreshMove(state, move)
  return move
}

// ---- 到离岗回报 ----

function latestReport(leg, kind) {
  return [...leg.reports].reverse().find(r => r.kind === kind && !r.supersededBy) ?? null
}

// 有效到离岗日期：项目办核实结论优先，否则取未被更正的最新回报
export function effectiveDates(leg) {
  if (leg.verified) return { dep: leg.verified.departureOn ?? null, arr: leg.verified.arrivalOn ?? null, source: 'office' }
  return { dep: latestReport(leg, 'departure')?.on ?? null, arr: latestReport(leg, 'arrival')?.on ?? null, source: 'reports' }
}

export function reportConfirmation(state, input) {
  const move = mustMove(state, input.move)
  if (move.state === 'withdrawn') fail(409, 'move-withdrawn', '申请已撤回，不能上报到离岗')
  if (move.state === 'collecting') fail(409, 'not-confirmed', '承诺未齐备，尚不能上报到离岗')
  const leg = move.legs.find(l => l.volunteer === input.person) ?? fail(404, 'no-leg', `${input.person} 不在该申请中`)
  const kind = input.kind
  if (!['arrival', 'departure'].includes(kind)) fail(400, 'bad-kind', '回报类型须为 arrival 或 departure')
  const expectSite = kind === 'arrival' ? leg.toStation : leg.fromStation
  if (input.station !== expectSite) fail(403, 'wrong-station', `${kind === 'arrival' ? '到岗' : '离岗'}确认须由 ${expectSite} 站上报`)
  checkDay(input.on, 'on')
  if (input.ref && leg.reports.some(r => r.ref === input.ref)) {
    return { report: leg.reports.find(r => r.ref === input.ref), created: false, travel: legTravel(state, leg) }
  }
  const ref = input.ref ?? `RP${String(++state.seq.report).padStart(3, '0')}`
  const report = { ref, kind, site: input.station, on: input.on, reportedAt: state.now(), supersedes: null, supersededBy: null }
  leg.reports.push(report)
  leg.verified = null
  logEvent(state, kind === 'arrival' ? 'arrived' : 'departed', { move: move.ref, person: leg.volunteer, site: input.station, on: input.on, ref })
  maybeComplete(state, move)
  return { report, created: true, travel: legTravel(state, leg) }
}

// 更正须由原上报站提交，新回报取代旧回报
export function correctReport(state, input) {
  checkDay(input.on, 'on')
  for (const move of state.moves.values()) {
    for (const leg of move.legs) {
      const old = leg.reports.find(r => r.ref === input.supersedes)
      if (!old) continue
      if (old.supersededBy) fail(409, 'already-corrected', '原回报已被更正过')
      if (old.site !== input.station) fail(403, 'wrong-station', '更正须由原上报站提交')
      if (input.move && input.move !== move.ref) fail(409, 'move-mismatch', '更正与申请不符')
      if (input.person && input.person !== leg.volunteer) fail(409, 'person-mismatch', '更正与志愿者不符')
      if (input.ref && leg.reports.some(r => r.ref === input.ref)) {
        return { report: leg.reports.find(r => r.ref === input.ref), created: false, travel: legTravel(state, leg) }
      }
      const ref = input.ref ?? `RP${String(++state.seq.report).padStart(3, '0')}`
      const report = { ref, kind: old.kind, site: old.site, on: input.on, reportedAt: state.now(), supersedes: old.ref, supersededBy: null }
      old.supersededBy = ref
      leg.reports.push(report)
      leg.verified = null
      logEvent(state, 'report-corrected', { move: move.ref, person: leg.volunteer, supersedes: old.ref, ref, on: input.on })
      maybeComplete(state, move)
      return { report, created: true, travel: legTravel(state, leg) }
    }
  }
  fail(404, 'no-report', `原回报不存在：${input.supersedes}`)
}

// 到离岗出现重叠等矛盾时，以项目办核实为准
export function verifyLeg(state, moveRef, person, input) {
  const move = mustMove(state, moveRef)
  const leg = move.legs.find(l => l.volunteer === person) ?? fail(404, 'no-leg', `${person} 不在该申请中`)
  if (input.departureOn) checkDay(input.departureOn, 'departureOn')
  if (input.arrivalOn) checkDay(input.arrivalOn, 'arrivalOn')
  leg.verified = { departureOn: input.departureOn ?? null, arrivalOn: input.arrivalOn ?? null, note: input.note ?? null, at: state.now() }
  logEvent(state, 'leg-verified', { move: moveRef, person, departureOn: leg.verified.departureOn, arrivalOn: leg.verified.arrivalOn })
  maybeComplete(state, move)
  return legTravel(state, leg)
}

export function legPhase(state, leg, eff = effectiveDates(leg)) {
  const { dep, arr } = eff
  if (!dep && !arr) return { phase: 'awaiting-travel' }
  if (arr && !dep) {
    return { phase: 'pending-verification', missing: 'departure', pendingInterval: { from: arr, to: null }, needProofFrom: leg.fromStation }
  }
  if (dep && !arr) {
    return { phase: 'pending-verification', missing: 'arrival', pendingInterval: { from: dep, to: null }, needProofFrom: leg.toStation }
  }
  if (cmpDay(dep, arr) > 0) {
    return {
      phase: 'disputed',
      disputedInterval: { from: arr, to: dep },
      correctionNeededFrom: [
        { station: leg.fromStation, report: latestReport(leg, 'departure')?.ref ?? null, on: dep },
        { station: leg.toStation, report: latestReport(leg, 'arrival')?.ref ?? null, on: arr },
      ],
    }
  }
  const days = diffDays(dep, arr)
  return { phase: 'reconciled', transit: { from: dep, to: arr, days, guaranteedDays: Math.min(days, state.policy.guaranteedTransitDays) } }
}

export function legTravel(state, leg) {
  const eff = effectiveDates(leg)
  return { departure: eff.dep, arrival: eff.arr, source: eff.source, ...legPhase(state, leg, eff) }
}

function maybeComplete(state, move) {
  if (['withdrawn', 'completed'].includes(move.state)) return
  if (move.legs.every(leg => legPhase(state, leg).phase === 'reconciled')) {
    move.state = 'completed'
    logEvent(state, 'move-completed', { move: move.ref })
  }
}

// ---- 派值与住宿的交接期保护 ----

export function releasePost(state, postId, station) {
  const post = state.positions.get(postId) ?? fail(404, 'no-post', `岗位不存在：${postId}`)
  if (post.station !== station) fail(403, 'wrong-station', '只能办理本站岗位')
  const holder = post.filled
  if (!holder) return { released: false, reason: '岗位本就空缺' }
  const move = activeMoveOf(state, holder)
  if (move && move.state !== 'collecting') {
    const leg = move.legs.find(l => l.volunteer === holder)
    const eff = effectiveDates(leg)
    if (!eff.arr) {
      fail(409, 'handover-protected', '新站尚未签到，交接期内不得清除派值或住宿', { move: move.ref, aim: move.aim, holder })
    }
    post.filled = null
    const releaseDate = eff.dep ?? eff.arr
    logEvent(state, 'post-released', { post: postId, holder, releaseDate, move: move.ref })
    return { released: true, releaseDate }
  }
  post.filled = null
  logEvent(state, 'post-released', { post: postId, holder, releaseDate: state.now() })
  return { released: true, releaseDate: state.now() }
}

// 站点登记本站床位的本地台账（宿管接口无此床位时的兜底依据）
export function setLocalHousing(state, station, bedId, status) {
  if (!['ready', 'maintenance'].includes(status)) fail(400, 'bad-status', '床位状态须为 ready 或 maintenance')
  const bed = state.beds.get(bedId)
  if (bed && bed.station !== station) fail(403, 'wrong-station', '只能登记本站床位')
  const record = { id: bedId, station, localStatus: status }
  state.beds.set(bedId, record)
  logEvent(state, 'housing-updated', { bed: bedId, station, status })
  return record
}

// 岗位条件变化：失去资格的承诺随即失效
export function updateSkills(state, personId, skills) {
  const person = state.people.get(personId) ?? fail(404, 'no-person', `志愿者不存在：${personId}`)
  person.skills = [...skills]
  logEvent(state, 'skills-updated', { person: personId, skills: person.skills })
  for (const move of state.moves.values()) refreshMove(state, move)
  return person
}

// ---- 补助核算 ----

// 逐日归属：同一志愿者一天至多归一站；途中与争议日单独标出
export function monthlyAttribution(state, person, yearMonth) {
  const days = daysOfMonth(yearMonth)
  const first = days[0]
  const legs = []
  for (const move of state.moves.values()) {
    if (move.state === 'withdrawn') continue
    for (const leg of move.legs) {
      if (leg.volunteer !== person) continue
      const eff = effectiveDates(leg)
      if (eff.dep || eff.arr) legs.push({ leg, eff })
    }
  }
  legs.sort((a, b) => cmpDay(a.eff.dep ?? a.eff.arr, b.eff.dep ?? b.eff.arr))
  let running = postOf(state, person)?.station ?? null
  for (const { leg, eff } of legs) {
    if (eff.arr && cmpDay(eff.arr, first) < 0) running = leg.toStation
  }
  const perDay = []
  for (const date of days) {
    const day = { date, station: running, transit: false, disputed: false, pending: null }
    for (const { leg, eff } of legs) {
      const D = eff.dep
      const A = eff.arr
      if (D && A) {
        if (cmpDay(D, A) <= 0) {
          if (cmpDay(date, D) >= 0 && cmpDay(date, A) < 0) { day.station = null; day.transit = true }
          else if (cmpDay(date, A) >= 0) day.station = leg.toStation
        } else {
          // 两站回报矛盾：重叠日暂扣，待更正
          if (cmpDay(date, A) >= 0 && cmpDay(date, D) < 0) { day.station = null; day.disputed = true }
          else if (cmpDay(date, D) >= 0) day.station = leg.toStation
        }
      } else if (A) {
        if (cmpDay(date, A) >= 0) day.station = leg.toStation
        else day.pending = '离岗未报'
      } else if (D) {
        if (cmpDay(date, D) >= 0) { day.station = null; day.transit = true; day.pending = '到岗未报' }
      }
    }
    perDay.push(day)
    if (day.station) running = day.station
  }
  return perDay
}

export function subsidyForMonth(state, person, yearMonth) {
  checkMonth(yearMonth)
  if (!state.people.has(person)) fail(404, 'no-person', `志愿者不存在：${person}`)
  const perDay = monthlyAttribution(state, person, yearMonth)
  const policy = state.policy
  const byStation = new Map()
  const pending = []
  let transitDays = 0
  let guaranteedDays = 0
  let unguaranteedDays = 0
  let disputedDays = 0
  let run = 0
  for (const day of perDay) {
    if (day.transit) {
      transitDays++
      run++
      if (run <= policy.guaranteedTransitDays) guaranteedDays++
      else unguaranteedDays++
    } else {
      run = 0
    }
    if (day.station) byStation.set(day.station, (byStation.get(day.station) ?? 0) + 1)
    if (day.disputed) disputedDays++
    if (day.pending) pending.push({ date: day.date, reason: day.pending })
  }
  const service = [...byStation.entries()].sort().map(([station, days]) => ({ station, days, fen: days * policy.serviceDayFen }))
  const payableServiceFen = service.reduce((sum, item) => sum + item.fen, 0)
  return {
    person, yearMonth,
    service, payableServiceFen,
    transit: { days: transitDays, guaranteedDays, unguaranteedDays, fen: guaranteedDays * policy.transitDayFen },
    disputed: { days: disputedDays, withheldFen: disputedDays * policy.serviceDayFen },
    pending, perDay, policy,
  }
}

// 已核定月份到账后发现两站都有申报：保留旧凭条，按实付（实际服务 + 有保障途中天数）出具差额
export async function settleMonth(state, ctx, person, yearMonth) {
  checkMonth(yearMonth)
  const posted = await ctx.partner.payment(person, yearMonth)
  if (!posted) fail(404, 'no-posted-receipt', `${person} ${yearMonth} 无已入账凭条，无需差额处理`)
  const actual = subsidyForMonth(state, person, yearMonth)
  const actualTotalFen = actual.payableServiceFen + actual.transit.fen
  const previouslySettledFen = state.settlements
    .filter(s => s.person === person && s.yearMonth === yearMonth)
    .reduce((sum, s) => sum + s.differenceFen, 0)
  const differenceFen = actualTotalFen - posted.serviceFen - previouslySettledFen
  const record = {
    id: `ST${String(state.settlements.length + 1).padStart(3, '0')}`,
    person, yearMonth,
    keptReceipt: posted.receipt,
    postedServiceFen: posted.serviceFen,
    actualServiceFen: actual.payableServiceFen,
    actualTransitFen: actual.transit.fen,
    actualTotalFen,
    previouslySettledFen,
    differenceFen,
    direction: differenceFen > 0 ? '补发' : differenceFen < 0 ? '追回' : '无差额',
    disputedDays: actual.disputed.days,
    pendingDays: actual.pending.length,
    travel: { postedFen: posted.travelFen ?? 0, verifiedTicketsFen: verifiedTicketsFen(state, person, yearMonth) },
    createdAt: state.now(),
  }
  state.settlements.push(record)
  logEvent(state, 'settlement', { person, yearMonth, id: record.id, differenceFen, keptReceipt: posted.receipt })
  return record
}

// ---- 票据 ----

export function addTicket(state, input) {
  const person = state.people.get(input.person) ?? fail(404, 'no-person', `志愿者不存在：${input.person}`)
  checkDay(input.on, 'on')
  if (!Number.isInteger(input.amountFen) || input.amountFen <= 0) fail(400, 'bad-amount', '金额须为正整数（分）')
  if (!/^[A-Z]{3}$/.test(input.currency ?? '')) fail(400, 'bad-currency', '币种须为三位字母代码')
  if (input.ref && state.tickets.has(input.ref)) return { ticket: state.tickets.get(input.ref), created: false }
  const ref = input.ref ?? `TK${String(++state.seq.ticket).padStart(3, '0')}`
  const ticket = {
    ref, person: person.id, from: input.from, to: input.to, on: input.on,
    amountFen: input.amountFen, currency: input.currency,
    status: 'submitted', matchedMove: null, createdAt: state.now(),
  }
  verifyTicket(state, ticket)
  state.tickets.set(ref, ticket)
  logEvent(state, 'ticket-submitted', { ticket: ref, person: person.id, status: ticket.status })
  return { ticket, created: true }
}

// 票据按原行程核对：以申请记录为准，岗位或承诺后续失效不改变核对口径；
// 票据只属本人，不存在因岗位失效自动转给另一人的路径
function verifyTicket(state, ticket) {
  for (const move of state.moves.values()) {
    for (const leg of move.legs) {
      if (leg.volunteer !== ticket.person) continue
      const gap = diffDays(move.aim, ticket.on)
      if (leg.fromStation === ticket.from && leg.toStation === ticket.to && gap >= -7 && gap <= 14) {
        ticket.status = 'verified'
        ticket.matchedMove = move.ref
        return
      }
    }
  }
  ticket.status = 'pending-review'
}

export const ticketsOf = (state, person) => [...state.tickets.values()].filter(t => t.person === person)

function verifiedTicketsFen(state, person, yearMonth) {
  const totals = {}
  for (const ticket of ticketsOf(state, person)) {
    if (ticket.status !== 'verified' || ticket.on.slice(0, 7) !== yearMonth) continue
    totals[ticket.currency] = (totals[ticket.currency] ?? 0) + ticket.amountFen
  }
  return totals
}

// ---- 视图 ----

export function moveView(state, move) {
  return {
    ref: move.ref, kind: move.kind, state: move.state, aim: move.aim, createdAt: move.createdAt,
    legs: move.legs.map(leg => {
      const offers = move.offers.filter(o => o.leg === leg.volunteer)
      const offer = offers.find(o => o.state === 'issued') ?? offers.at(-1) ?? null
      return {
        volunteer: leg.volunteer,
        from: { post: leg.fromPost, station: leg.fromStation },
        to: { post: leg.toPost, station: leg.toStation },
        offer: offer && {
          ref: offer.ref, post: offer.post, bed: offer.bed, expires: offer.expires,
          state: offer.state, lapseReason: offer.lapseReason ?? null,
        },
        travel: legTravel(state, leg),
      }
    }),
    confirmedScope: move.confirmedScope,
    expectedScope: expectedScope(state, move),
    withdrawnBy: move.withdrawnBy,
    history: state.events.filter(e => e.move === move.ref),
  }
}

function nextStepText(state, move, person) {
  const leg = move.legs.find(l => l.volunteer === person)
  switch (move.state) {
    case 'collecting': {
      const mine = move.offers.some(o => o.leg === person && o.state === 'issued')
      if (!mine) return `等待 ${leg.toStation} 站核对岗位资格与拟入岗时段床位，发出接收承诺`
      const waiting = move.legs.filter(l => !move.offers.some(o => o.leg === l.volunteer && o.state === 'issued')).map(l => l.volunteer)
      return waiting.length
        ? `本人接收承诺已发出；交换事项须双方承诺齐备后才确认，仍在等待 ${waiting.join('、')} 一侧的承诺`
        : '承诺齐备，待确认'
    }
    case 'confirmed': {
      const phase = legPhase(state, leg)
      if (phase.phase === 'reconciled') return '到离岗已核对，调岗交接完成'
      if (phase.phase === 'disputed') return '到离岗回报矛盾，项目办核实中，实服务补助暂只发无争议部分'
      if (phase.phase === 'pending-verification') {
        return phase.missing === 'departure'
          ? `已到 ${leg.toStation} 站报到，离岗证明待 ${leg.fromStation} 补报`
          : `已离岗，请前往 ${leg.toStation} 站 ${leg.toPost} 岗报到`
      }
      return `承诺已齐备：拟 ${move.aim} 到 ${leg.toStation} 站 ${leg.toPost} 岗报到；交接期内原站保留派值与住宿，新站未签到不会被清退`
    }
    case 'recoordinating':
      return '部分承诺失效，项目办重新协调中，暂按原岗服务，先不要启程'
    case 'awaiting-reconfirm':
      return '协调后的方案与已确认范围有变更，待项目办重新确认，先不要启程'
    case 'withdrawn':
      return move.withdrawnBy === person
        ? '已撤回申请，岗位不变'
        : '对方已退出，交换申请整体作废（不转为单人调动），如需调动请重新申请'
    case 'completed':
      return '调岗完成'
    default:
      return ''
  }
}

export function volunteerView(state, personId) {
  const person = state.people.get(personId) ?? fail(404, 'no-person', `志愿者不存在：${personId}`)
  const post = postOf(state, personId)
  const move = activeMoveOf(state, personId) ?? lastMoveOf(state, personId)
  let moveInfo = null
  if (move) {
    refreshMove(state, move)
    const leg = move.legs.find(l => l.volunteer === personId)
    const counterpart = move.kind === 'swap' ? move.legs.find(l => l.volunteer !== personId)?.volunteer ?? null : null
    moveInfo = {
      ref: move.ref, kind: move.kind, state: move.state, aim: move.aim,
      from: { post: leg.fromPost, station: leg.fromStation },
      to: { post: leg.toPost, station: leg.toStation },
      counterpart,
      canWithdraw: WITHDRAWABLE.includes(move.state),
      nextStep: nextStepText(state, move, personId),
      travel: legTravel(state, leg),
    }
  }
  return {
    id: personId, skills: person.skills,
    post: post?.id ?? null, station: post?.station ?? null,
    move: moveInfo,
  }
}

// 站点只能看本站的安排：释放日期、拟接任、需补证明的事实；不含任何个人票据细节
export function stationSchedule(state, stationId) {
  const posts = []
  for (const post of state.positions.values()) {
    if (post.station !== stationId) continue
    let release = null
    if (post.filled) {
      const move = activeMoveOf(state, post.filled)
      if (move) {
        refreshMove(state, move)
        const leg = move.legs.find(l => l.volunteer === post.filled)
        const eff = effectiveDates(leg)
        release = {
          date: eff.dep ?? move.aim,
          planned: !eff.dep,
          note: eff.arr ? '新站已签到，可办理交接释放' : '交接期保障中：新站未签到，不得清除派值或住宿',
        }
      }
    }
    const incoming = []
    for (const move of state.moves.values()) {
      if (['withdrawn', 'completed'].includes(move.state)) continue
      for (const leg of move.legs) {
        if (leg.toPost !== post.id) continue
        const eff = effectiveDates(leg)
        const offer = move.offers.filter(o => o.leg === leg.volunteer).at(-1)
        incoming.push({ volunteer: leg.volunteer, move: move.ref, aim: move.aim, arrivedOn: eff.arr, offerState: offer?.state ?? 'pending' })
      }
    }
    posts.push({ post: post.id, need: post.need, bed: post.bed, holder: post.filled, release, incoming })
  }
  const proofs = []
  for (const move of state.moves.values()) {
    if (move.state === 'withdrawn') continue
    for (const leg of move.legs) {
      if (leg.fromStation !== stationId && leg.toStation !== stationId) continue
      const phase = legPhase(state, leg)
      if (phase.phase === 'pending-verification') {
        proofs.push({
          move: move.ref, person: leg.volunteer,
          fact: phase.missing === 'departure'
            ? `${leg.volunteer} 到岗已登记（${phase.pendingInterval.from}），离岗证明待 ${leg.fromStation} 补报`
            : `${leg.volunteer} 离岗已登记（${phase.pendingInterval.from}），到岗证明待 ${leg.toStation} 补报`,
          needProofFrom: phase.needProofFrom,
          ourTurn: phase.needProofFrom === stationId,
        })
      } else if (phase.phase === 'disputed') {
        proofs.push({
          move: move.ref, person: leg.volunteer,
          fact: `${leg.volunteer} 到离岗回报矛盾（离岗 ${phase.correctionNeededFrom[0].on} / 到岗 ${phase.correctionNeededFrom[1].on}），待更正`,
          correctionNeededFrom: phase.correctionNeededFrom,
          ourTurn: phase.correctionNeededFrom.some(c => c.station === stationId),
        })
      }
    }
  }
  return { station: stationId, generatedAt: state.now(), posts, proofs }
}

// 项目办待办：待核区间、回报矛盾、重新协调
export function officePending(state) {
  const pendingVerification = []
  const disputes = []
  const coordination = []
  for (const move of state.moves.values()) {
    if (['withdrawn', 'completed'].includes(move.state)) continue
    refreshMove(state, move)
    if (move.state === 'recoordinating' || move.state === 'awaiting-reconfirm') {
      coordination.push({
        move: move.ref, state: move.state,
        note: move.state === 'recoordinating' ? '部分承诺失效，待重新协调' : '协调范围有变更，待项目办重新确认',
      })
    }
    for (const leg of move.legs) {
      const phase = legPhase(state, leg)
      if (phase.phase === 'pending-verification') pendingVerification.push({ move: move.ref, person: leg.volunteer, ...phase })
      else if (phase.phase === 'disputed') disputes.push({ move: move.ref, person: leg.volunteer, ...phase })
    }
  }
  return { generatedAt: state.now(), pendingVerification, disputes, coordination }
}
