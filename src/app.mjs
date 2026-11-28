import { createServer } from 'node:http'
import {
  DomainError,
  addTicket,
  confirmMove,
  correctReport,
  createMove,
  createState,
  issueOffer,
  moveView,
  mustMove,
  officePending,
  releasePost,
  reportConfirmation,
  revalidateMove,
  settleMonth,
  setLocalHousing,
  stationSchedule,
  subsidyForMonth,
  ticketsOf,
  updateSkills,
  verifyLeg,
  volunteerView,
  withdrawMove,
  withdrawOffer,
} from './domain.mjs'
import { PartnerDown, createPartnerClient } from './partner-client.mjs'

const MAX_BODY = 64 * 1024

async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) return undefined
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function createApp(options = {}) {
  const state = options.state ?? createState(options.postings ?? {}, { now: options.now })
  const partner = options.partner ?? createPartnerClient(options.partnerBase ?? 'http://127.0.0.1:4100')
  const ctx = { state, partner }
  const routes = []
  const on = (method, pattern, handler) => routes.push({ method, parts: pattern.split('/').filter(Boolean), handler })

  const officeOnly = c => {
    if (c.role !== 'office') throw new DomainError(403, 'forbidden', '仅项目办可办理')
  }
  const stationGuard = (c, station) => {
    if (c.role === 'office') return
    if (c.role === 'station' && c.station === station) return
    throw new DomainError(403, 'forbidden', '站点只能办理本站的安排')
  }
  const selfOrOffice = (c, id) => {
    if (c.role === 'office') return
    if (c.role === 'volunteer' && c.actor === id) return
    throw new DomainError(403, 'forbidden', '仅本人或项目办可查看个人行程与票据')
  }

  on('GET', '/health', () => ({ status: 200, body: { ok: true } }))

  // ---- 项目办 ----

  on('POST', '/office/moves', c => {
    officeOnly(c)
    const { move, created } = createMove(state, c.body)
    return { status: created ? 201 : 200, body: { created, move: moveView(state, move) } }
  })

  on('GET', '/office/moves', c => {
    officeOnly(c)
    return { status: 200, body: { moves: [...state.moves.values()].map(m => moveView(state, mustMove(state, m.ref))) } }
  })

  on('GET', '/office/moves/:ref', c => {
    officeOnly(c)
    return { status: 200, body: { move: moveView(state, mustMove(state, c.params.ref)) } }
  })

  on('POST', '/office/moves/:ref/confirm', c => {
    officeOnly(c)
    const { move, changed } = confirmMove(state, c.params.ref)
    return { status: 200, body: { changed, move: moveView(state, move) } }
  })

  on('POST', '/office/moves/:ref/revalidate', async c => {
    officeOnly(c)
    const move = await revalidateMove(state, ctx, c.params.ref)
    return { status: 200, body: { move: moveView(state, move) } }
  })

  on('POST', '/office/moves/:ref/verify', c => {
    officeOnly(c)
    const travel = verifyLeg(state, c.params.ref, c.body.person, c.body)
    return { status: 200, body: { travel } }
  })

  on('GET', '/office/pending', c => {
    officeOnly(c)
    return { status: 200, body: officePending(state) }
  })

  on('GET', '/office/subsidies/:person/:yearMonth', c => {
    officeOnly(c)
    return { status: 200, body: subsidyForMonth(state, c.params.person, c.params.yearMonth) }
  })

  on('POST', '/office/settlements', async c => {
    officeOnly(c)
    const record = await settleMonth(state, ctx, c.body.person, c.body.yearMonth)
    return { status: 201, body: { settlement: record } }
  })

  on('GET', '/office/settlements', c => {
    officeOnly(c)
    const person = c.query.get('person')
    const yearMonth = c.query.get('yearMonth')
    const list = state.settlements.filter(s => (!person || s.person === person) && (!yearMonth || s.yearMonth === yearMonth))
    return { status: 200, body: { settlements: list } }
  })

  on('POST', '/office/people/:id/skills', c => {
    officeOnly(c)
    if (!Array.isArray(c.body.skills)) throw new DomainError(400, 'bad-skills', 'skills 须为数组')
    return { status: 200, body: { person: updateSkills(state, c.params.id, c.body.skills) } }
  })

  on('GET', '/office/people/:id/tickets', c => {
    officeOnly(c)
    return { status: 200, body: { tickets: ticketsOf(state, c.params.id) } }
  })

  on('GET', '/office/events', c => {
    officeOnly(c)
    return { status: 200, body: { events: state.events } }
  })

  // ---- 站点 ----

  on('POST', '/stations/:station/offers', async c => {
    stationGuard(c, c.params.station)
    const { offer, created } = await issueOffer(state, ctx, { ...c.body, station: c.params.station })
    return { status: created ? 201 : 200, body: { created, offer } }
  })

  on('POST', '/stations/:station/offers/:ref/withdraw', c => {
    stationGuard(c, c.params.station)
    return { status: 200, body: { offer: withdrawOffer(state, c.params.ref, c.params.station) } }
  })

  on('POST', '/stations/:station/arrivals', c => {
    stationGuard(c, c.params.station)
    const result = reportConfirmation(state, { ...c.body, kind: 'arrival', station: c.params.station })
    return { status: result.created ? 201 : 200, body: result }
  })

  on('POST', '/stations/:station/departures', c => {
    stationGuard(c, c.params.station)
    const result = reportConfirmation(state, { ...c.body, kind: 'departure', station: c.params.station })
    return { status: result.created ? 201 : 200, body: result }
  })

  on('POST', '/stations/:station/corrections', c => {
    stationGuard(c, c.params.station)
    const result = correctReport(state, { ...c.body, station: c.params.station })
    return { status: result.created ? 201 : 200, body: result }
  })

  on('GET', '/stations/:station/schedule', c => {
    stationGuard(c, c.params.station)
    return { status: 200, body: stationSchedule(state, c.params.station) }
  })

  on('POST', '/stations/:station/posts/:post/release', c => {
    stationGuard(c, c.params.station)
    return { status: 200, body: releasePost(state, c.params.post, c.params.station) }
  })

  on('POST', '/stations/:station/housing/:bed', c => {
    stationGuard(c, c.params.station)
    return { status: 200, body: { bed: setLocalHousing(state, c.params.station, c.params.bed, c.body.status) } }
  })

  // ---- 志愿者 ----

  on('GET', '/volunteers/:id/status', c => {
    selfOrOffice(c, c.params.id)
    return { status: 200, body: volunteerView(state, c.params.id) }
  })

  on('POST', '/volunteers/:id/withdraw', c => {
    selfOrOffice(c, c.params.id)
    const move = withdrawMove(state, c.body.move, c.params.id)
    return { status: 200, body: { move: moveView(state, move) } }
  })

  on('GET', '/volunteers/:id/tickets', c => {
    selfOrOffice(c, c.params.id)
    return { status: 200, body: { tickets: ticketsOf(state, c.params.id) } }
  })

  on('POST', '/volunteers/:id/tickets', c => {
    selfOrOffice(c, c.params.id)
    const { ticket, created } = addTicket(state, { ...c.body, person: c.params.id })
    return { status: created ? 201 : 200, body: { created, ticket } }
  })

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const parts = url.pathname.split('/').filter(Boolean)
      for (const route of routes) {
        if (route.method !== req.method || route.parts.length !== parts.length) continue
        const params = {}
        let matched = true
        for (let i = 0; i < parts.length; i++) {
          if (route.parts[i].startsWith(':')) params[route.parts[i].slice(1)] = decodeURIComponent(parts[i])
          else if (route.parts[i] !== parts[i]) { matched = false; break }
        }
        if (!matched) continue
        const body = req.method === 'GET' ? {} : await readJson(req)
        if (body === undefined) return send(res, 422, { error: 'bad-json', message: '请求体须为 JSON' })
        const callCtx = {
          params,
          query: url.searchParams,
          body,
          role: req.headers['x-role'] ?? 'office',
          station: req.headers['x-station'],
          actor: req.headers['x-actor'],
        }
        const result = await route.handler(callCtx)
        return send(res, result.status ?? 200, result.body)
      }
      send(res, 404, { error: 'not-found', message: '未知接口' })
    } catch (err) {
      if (err instanceof DomainError) {
        send(res, err.status, { error: err.code, message: err.message, details: err.details })
      } else if (err instanceof PartnerDown) {
        send(res, 502, { error: 'partner-down', message: err.message })
      } else {
        send(res, 500, { error: 'internal', message: String(err?.message ?? err) })
      }
    }
  })

  return { server, state, partner }
}
