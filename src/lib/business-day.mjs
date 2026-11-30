export function businessDayKey(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function businessDayStart(now = new Date()) {
  return new Date(`${businessDayKey(now)}T00:00:00+08:00`).toISOString();
}

export function nextBusinessDay(now = new Date()) {
  return new Date(Date.parse(businessDayStart(now)) + 86_400_000).toISOString();
}
