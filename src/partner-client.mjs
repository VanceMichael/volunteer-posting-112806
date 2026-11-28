import { monthAbbr } from './dates.mjs'

export class PartnerDown extends Error {
  constructor(path) {
    super(`对接方不可达：${path}`)
    this.name = 'PartnerDown'
  }
}

export function createPartnerClient(base) {
  async function get(path) {
    let res
    try {
      res = await fetch(base + path, { signal: AbortSignal.timeout(3000) })
    } catch {
      throw new PartnerDown(path)
    }
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`对接方响应异常 ${res.status}：${path}`)
    return res.json()
  }
  return {
    // 床位就绪以宿管接口为准；接口查无此床位或离线时返回 null，由本站台账兜底
    async housing(bed) {
      try {
        return await get(`/housing/rooms/${encodeURIComponent(bed)}`)
      } catch (err) {
        if (err instanceof PartnerDown) return null
        throw err
      }
    },
    // 月度凭条必须以对接方为准，离线时向上抛错（服务返回 502）
    payment: (person, yearMonth) => get(`/fund/payments/${encodeURIComponent(person)}-${monthAbbr(yearMonth)}`),
  }
}
