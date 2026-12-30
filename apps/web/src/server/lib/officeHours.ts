export const OFFICE_CLOSED_MESSAGE = 'Office hours: Mon–Sat, 10:00 AM – 7:30 PM IST. Sunday off.';

/** Monday to Saturday, 10:00 up to 19:30 India time */
export function isOfficeOpen(at = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return get('weekday') !== 'Sun' && minutes >= 10 * 60 && minutes < 19 * 60 + 30;
}
