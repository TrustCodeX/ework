// Times are stored in UTC and read in the reader's time zone. The server runs
// in UTC, so every format here has to say the zone, or it shows UTC.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dueLabel, formatDateTime } from '../src/i18n.ts';
import { parseDue } from '../src/tasks.ts';
import { dayIn, isoToZoned, isTimeZone, zonedToIso } from '../src/time.ts';

describe('time zones', () => {
  it('shows a due instant in the reader zone, not the server one', () => {
    const due = '2026-11-06T20:00:00.000Z';
    assert.match(dueLabel('pt', due, 'America/Sao_Paulo').text, /17:00/);
    assert.match(dueLabel('pt', due, 'UTC').text, /20:00/);
    assert.match(formatDateTime('pt', due, 'America/Sao_Paulo'), /17:00/);
  });

  it('counts calendar days from where the reader is', () => {
    // 22:30 of 5 November in São Paulo, already the 6th in UTC.
    const now = new Date('2026-11-06T01:30:00.000Z');
    assert.equal(dueLabel('en', '2026-11-06', 'America/Sao_Paulo', now).text, 'tomorrow');
    assert.equal(dueLabel('en', '2026-11-06', 'UTC', now).text, 'today');
    const yesterday = dueLabel('en', '2026-11-05', 'UTC', now);
    assert.equal(yesterday.overdue, true);
    assert.deepEqual(dueLabel('en', '2026-11-05', 'America/Sao_Paulo', now), { text: 'today', overdue: false });
  });

  it('reads a due time without an offset as the sender local time', () => {
    assert.equal(parseDue('2026-11-06T17:00', 'America/Sao_Paulo'), '2026-11-06T20:00:00.000Z');
    assert.equal(parseDue('2026-11-06T17:00:00', 'America/Sao_Paulo'), '2026-11-06T20:00:00.000Z');
    // An offset is exact, whatever the zone.
    assert.equal(parseDue('2026-11-06T17:00:00-03:00', 'Asia/Tokyo'), '2026-11-06T20:00:00.000Z');
    assert.equal(parseDue('2026-11-06T20:00:00Z', 'America/Sao_Paulo'), '2026-11-06T20:00:00.000Z');
    assert.equal(parseDue('2026-11-06', 'Asia/Tokyo'), '2026-11-06', 'a calendar day stays a day');
  });

  it('converts between instants and local times, across a daylight saving change', () => {
    assert.equal(isoToZoned('2026-11-06T20:00:00.000Z', 'America/Sao_Paulo'), '2026-11-06T17:00:00');
    // New York leaves daylight saving on 1 November 2026: 17:00 is UTC-4 before, UTC-5 after.
    assert.equal(zonedToIso('2026-10-30T17:00:00', 'America/New_York'), '2026-10-30T21:00:00.000Z');
    assert.equal(zonedToIso('2026-11-06T17:00:00', 'America/New_York'), '2026-11-06T22:00:00.000Z');
    assert.equal(dayIn(new Date('2026-11-06T01:30:00.000Z'), 'America/Sao_Paulo'), '2026-11-05');
  });

  it('knows a time zone from a name that is not one', () => {
    assert.equal(isTimeZone('America/Sao_Paulo'), true);
    assert.equal(isTimeZone('UTC'), true);
    assert.equal(isTimeZone('Mars/Olympus'), false);
    assert.equal(isTimeZone('; path=/'), false);
    assert.equal(isTimeZone(undefined), false);
  });
});
