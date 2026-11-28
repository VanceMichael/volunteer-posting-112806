const DAY_MS = 24 * 60 * 60 * 1000

export function parseDay(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? '')
  if (!match) throw new Error(`日期须为 YYYY-MM-DD：${text}`)
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(ms)) throw new Error(`无效日期：${text}`)
  return ms
}

export const fmtDay = ms => new Date(ms).toISOString().slice(0, 10)

export const addDays = (day, n) => fmtDay(parseDay(day) + n * DAY_MS)

// b - a 的天数差
export const diffDays = (a, b) => Math.round((parseDay(b) - parseDay(a)) / DAY_MS)

export const cmpDay = (a, b) => (a === b ? 0 : a < b ? -1 : 1)

export function daysOfMonth(yearMonth) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth ?? '')) throw new Error(`月份须为 YYYY-MM：${yearMonth}`)
  const [year, month] = yearMonth.split('-').map(Number)
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return Array.from({ length: last }, (_, i) => `${yearMonth}-${String(i + 1).padStart(2, '0')}`)
}

const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

// 对接方凭条路径使用的月份缩写，如 2026-12 -> DEC
export const monthAbbr = yearMonth => MONTH_ABBR[Number(yearMonth.slice(5, 7)) - 1]
