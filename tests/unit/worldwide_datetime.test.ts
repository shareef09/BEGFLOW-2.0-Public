import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatDateTimeInTimeZone,
  formatTimeInTimeZone,
  getEffectiveTimeZone,
} from '../../shared/datetime.ts';

describe('BEGFLOW 2.0 — Step 3C Worldwide Date/Time & Metadata Localization', () => {
  it('getEffectiveTimeZone validates IANA time zones and falls back explicitly to UTC', () => {
    assert.equal(getEffectiveTimeZone(null), 'UTC');
    assert.equal(getEffectiveTimeZone(undefined), 'UTC');
    assert.equal(getEffectiveTimeZone(''), 'UTC');
    assert.equal(getEffectiveTimeZone('   '), 'UTC');
    assert.equal(getEffectiveTimeZone('Invalid/Zone_XYZ'), 'UTC');
    assert.equal(getEffectiveTimeZone('America/New_York'), 'America/New_York');
    assert.equal(getEffectiveTimeZone('Europe/London'), 'Europe/London');
    assert.equal(getEffectiveTimeZone('Asia/Dubai'), 'Asia/Dubai');
    assert.equal(getEffectiveTimeZone('Asia/Singapore'), 'Asia/Singapore');
    assert.equal(getEffectiveTimeZone('Asia/Tokyo'), 'Asia/Tokyo');
    assert.equal(getEffectiveTimeZone('Asia/Kolkata'), 'Asia/Kolkata');
    assert.equal(getEffectiveTimeZone('  UTC  '), 'UTC');
  });

  it('formatTimeInTimeZone formats winter (standard time) instants accurately per tenant zone', () => {
    const winterUtc = '2026-01-15T14:30:45.000Z';

    const utcStr = formatTimeInTimeZone(winterUtc, null, 'en-US');
    assert.match(utcStr, /02:30:45/);
    assert.match(utcStr, /UTC/);

    const nyStr = formatTimeInTimeZone(winterUtc, 'America/New_York', 'en-US');
    assert.match(nyStr, /09:30:45/);
    assert.match(nyStr, /EST|GMT-5/);

    const tokyoStr = formatTimeInTimeZone(winterUtc, 'Asia/Tokyo', 'en-US');
    assert.match(tokyoStr, /11:30:45/);
    assert.match(tokyoStr, /JST|GMT\+9/);

    const dubaiStr = formatTimeInTimeZone(winterUtc, 'Asia/Dubai', 'en-US');
    assert.match(dubaiStr, /06:30:45/);
    assert.match(dubaiStr, /GST|GMT\+4/);

    const kolkataStr = formatTimeInTimeZone(winterUtc, 'Asia/Kolkata', 'en-US');
    assert.match(kolkataStr, /08:00:45/);
    assert.match(kolkataStr, /IST|GMT\+5:30/);
  });

  it('formatDateTimeInTimeZone handles DST transitions and day-rollover accurately', () => {
    // Summer instant: EDT (UTC-4), BST (UTC+1)
    const summerUtc = '2026-07-15T22:15:00.000Z';

    const london = formatDateTimeInTimeZone(summerUtc, 'Europe/London', 'en-US');
    assert.match(london, /Jul 15, 2026/);
    assert.match(london, /11:15/);
    assert.match(london, /BST|GMT\+1/);

    const singapore = formatDateTimeInTimeZone(summerUtc, 'Asia/Singapore', 'en-US');
    // Rolls over to Jul 16 in UTC+8
    assert.match(singapore, /Jul 16, 2026/);
    assert.match(singapore, /06:15/);

    const nySummer = formatDateTimeInTimeZone(summerUtc, 'America/New_York', 'en-US');
    assert.match(nySummer, /Jul 15, 2026/);
    assert.match(nySummer, /06:15/);
    assert.match(nySummer, /EDT|GMT-4/);

    // Invalid TZ falls back explicitly to UTC
    const invalidTz = formatDateTimeInTimeZone(summerUtc, 'Mars/Olympus_Mons', 'en-US');
    assert.match(invalidTz, /Jul 15, 2026/);
    assert.match(invalidTz, /10:15/);
    assert.match(invalidTz, /UTC/);
  });

  it('returns unparseable timestamps verbatim without throwing', () => {
    assert.equal(formatTimeInTimeZone('not-a-timestamp', 'America/New_York'), 'not-a-timestamp');
    assert.equal(formatDateTimeInTimeZone('invalid', 'Asia/Tokyo'), 'invalid');
  });

  it('keeps metadata.json and index.html worldwide without restricting copy to India', () => {
    const root = process.cwd();
    const metadataRaw = fs.readFileSync(path.join(root, 'metadata.json'), 'utf8');
    const metadata = JSON.parse(metadataRaw) as { name: string; description: string };
    assert.equal(metadata.name, 'BEGFLOW 2.0');
    assert.doesNotMatch(metadata.description, /Indian restaurants/i);
    assert.match(metadata.description, /worldwide/i);

    const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.match(indexHtml, /<title>BEGFLOW 2\.0<\/title>/);
    assert.doesNotMatch(indexHtml, /Indian restaurants/i);
    assert.match(indexHtml, /meta\s+name="description"[\s\S]*worldwide/i);
    assert.match(indexHtml, /property="og:description"[\s\S]*worldwide/i);
  });

  it('removes browser-local toLocaleString/toLocaleTimeString calls from Step 3C UI views', () => {
    const root = process.cwd();
    const checkedFiles = [
      'src/features/admin/RestaurantOverviewPanel.tsx',
      'src/features/admin/StaffSecurityPanel.tsx',
      'src/features/admin/AcceptInviteView.tsx',
    ];
    for (const rel of checkedFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /\.toLocale(?:Time|Date)?String\s*\(/,
        `${rel} should use shared/datetime.ts instead of browser-local formatting`,
      );
    }
  });
});
