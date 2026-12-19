// 北京时间无夏令时。仅在当天 02:00 及之后返回当天日期。
export function dueDay(now = Date.now()) {
  const local = new Date(now + 8 * 3600000)
  return local.getUTCHours() < 2 ? '' : local.toISOString().slice(0, 10)
}
