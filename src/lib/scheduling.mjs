const COUNTRY_TIMEZONES = new Map(Object.entries({
  CN: 'Asia/Shanghai', China: 'Asia/Shanghai', '中国': 'Asia/Shanghai',
  IN: 'Asia/Kolkata', India: 'Asia/Kolkata', '印度': 'Asia/Kolkata',
  JP: 'Asia/Tokyo', Japan: 'Asia/Tokyo', '日本': 'Asia/Tokyo',
  KR: 'Asia/Seoul', 'South Korea': 'Asia/Seoul', '韩国': 'Asia/Seoul',
  SG: 'Asia/Singapore', Singapore: 'Asia/Singapore', '新加坡': 'Asia/Singapore',
  MY: 'Asia/Kuala_Lumpur', Malaysia: 'Asia/Kuala_Lumpur', '马来西亚': 'Asia/Kuala_Lumpur',
  TH: 'Asia/Bangkok', Thailand: 'Asia/Bangkok', '泰国': 'Asia/Bangkok',
  VN: 'Asia/Ho_Chi_Minh', Vietnam: 'Asia/Ho_Chi_Minh', '越南': 'Asia/Ho_Chi_Minh',
  ID: 'Asia/Jakarta', Indonesia: 'Asia/Jakarta', '印度尼西亚': 'Asia/Jakarta',
  AE: 'Asia/Dubai', UAE: 'Asia/Dubai', 'United Arab Emirates': 'Asia/Dubai', '阿联酋': 'Asia/Dubai',
  SA: 'Asia/Riyadh', 'Saudi Arabia': 'Asia/Riyadh', '沙特阿拉伯': 'Asia/Riyadh',
  ZA: 'Africa/Johannesburg', 'South Africa': 'Africa/Johannesburg', '南非': 'Africa/Johannesburg',
  AU: 'Australia/Sydney', Australia: 'Australia/Sydney', '澳大利亚': 'Australia/Sydney',
  NZ: 'Pacific/Auckland', 'New Zealand': 'Pacific/Auckland', '新西兰': 'Pacific/Auckland',
  DE: 'Europe/Berlin', Germany: 'Europe/Berlin', '德国': 'Europe/Berlin',
  FR: 'Europe/Paris', France: 'Europe/Paris', '法国': 'Europe/Paris',
  IT: 'Europe/Rome', Italy: 'Europe/Rome', '意大利': 'Europe/Rome',
  ES: 'Europe/Madrid', Spain: 'Europe/Madrid', '西班牙': 'Europe/Madrid',
  NL: 'Europe/Amsterdam', Netherlands: 'Europe/Amsterdam', '荷兰': 'Europe/Amsterdam',
  PL: 'Europe/Warsaw', Poland: 'Europe/Warsaw', '波兰': 'Europe/Warsaw',
  TR: 'Europe/Istanbul', Turkey: 'Europe/Istanbul', Türkiye: 'Europe/Istanbul', '土耳其': 'Europe/Istanbul',
  GB: 'Europe/London', UK: 'Europe/London', 'United Kingdom': 'Europe/London', '英国': 'Europe/London',
  US: 'America/New_York', USA: 'America/New_York', 'United States': 'America/New_York', '美国': 'America/New_York',
  CA: 'America/Toronto', Canada: 'America/Toronto', '加拿大': 'America/Toronto',
  MX: 'America/Mexico_City', Mexico: 'America/Mexico_City', '墨西哥': 'America/Mexico_City',
  BR: 'America/Sao_Paulo', Brazil: 'America/Sao_Paulo', '巴西': 'America/Sao_Paulo',
  AR: 'America/Argentina/Buenos_Aires', Argentina: 'America/Argentina/Buenos_Aires', '阿根廷': 'America/Argentina/Buenos_Aires',
}));

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

export function resolveTimeZone(country, countryCode = '') {
  return COUNTRY_TIMEZONES.get(clean(countryCode).toUpperCase()) ||
    COUNTRY_TIMEZONES.get(clean(country)) || 'UTC';
}

function partsAt(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function isInsideSendWindow(date, timeZone, { startHour = 9, endHour = 16 } = {}) {
  const parts = partsAt(date, timeZone);
  const hour = Number(parts.hour) % 24;
  return !['Sat', 'Sun'].includes(parts.weekday) && hour >= startHour && hour < endHour;
}

export function nextSendTime({
  from = new Date(),
  timeZone = 'UTC',
  startHour = 9,
  endHour = 16,
  jitterMinutes = 0,
} = {}) {
  const start = new Date(from);
  start.setUTCSeconds(0, 0);
  const offset = Math.max(Number(jitterMinutes) || 0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + offset);
  if (isInsideSendWindow(start, timeZone, { startHour, endHour })) return start.toISOString();

  const candidate = new Date(start);
  candidate.setUTCMinutes(Math.ceil(candidate.getUTCMinutes() / 15) * 15, 0, 0);
  for (let index = 0; index < 8 * 24 * 4; index += 1) {
    if (isInsideSendWindow(candidate, timeZone, { startHour, endHour })) {
      return candidate.toISOString();
    }
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 15);
  }
  return start.toISOString();
}
