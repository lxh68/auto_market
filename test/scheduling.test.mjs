import assert from 'node:assert/strict';
import test from 'node:test';
import { isInsideSendWindow, nextSendTime, resolveTimeZone } from '../src/lib/scheduling.mjs';

test('country scheduling resolves common markets and moves work to local business hours', () => {
  assert.equal(resolveTimeZone('印度'), 'Asia/Kolkata');
  assert.equal(resolveTimeZone('', 'DE'), 'Europe/Berlin');
  const fridayNightUtc = new Date('2026-08-14T23:00:00.000Z');
  const next = new Date(nextSendTime({ from: fridayNightUtc, timeZone: 'Asia/Kolkata', startHour: 9, endHour: 16 }));
  assert.equal(isInsideSendWindow(next, 'Asia/Kolkata', { startHour: 9, endHour: 16 }), true);
  assert.ok(next > fridayNightUtc);
});
