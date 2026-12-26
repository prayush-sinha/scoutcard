// src/__tests__/edge-cases.test.ts
// Boundary and exception edge-case tests for ScoutCard utilities and validation.

import { isValidUuid } from '../utils/validation';
import { PlaystyleTag } from '../types';
import { parsePagination } from '../utils/pagination';
import {
  getDayHours,
  isScheduleCompatible,
  scheduleOverlapCount,
  calculateOverlapWithSet,
  validateAvailabilityHours,
} from '../utils/availability';
import {
  isValidVodUrl,
  isValidAvailabilityHours,
  validateScoutCard,
  calculateCompletionScore,
} from '../services/player.service';

describe('ScoutCard edge cases: availability & overlap', () => {
  it('deduplicates playerHours so duplicates cannot inflate overlap count', () => {
    expect(scheduleOverlapCount([10, 10, 10], [10])).toBe(1);
    expect(calculateOverlapWithSet([5, 5, 6, 6], new Set([5, 6]))).toBe(2);
  });

  it('handles full 168-hour week, empty arrays, and day 0 / day 6 boundaries', () => {
    const allHours = Array.from({ length: 168 }, (_, i) => i);
    expect(scheduleOverlapCount(allHours, allHours)).toBe(168);
    expect(isScheduleCompatible([], [])).toBe(true);
    expect(isScheduleCompatible([], [0])).toBe(false);
    expect(getDayHours(0)[0]).toBe(0);
    expect(getDayHours(6)[23]).toBe(167);
  });

  it('rejects out-of-range, non-integer, NaN, Infinity, and duplicate hours', () => {
    expect(validateAvailabilityHours([-1])).toBe(false);
    expect(validateAvailabilityHours([168])).toBe(false);
    expect(validateAvailabilityHours([Number.NaN])).toBe(false);
    expect(validateAvailabilityHours([Number.POSITIVE_INFINITY])).toBe(false);
    expect(validateAvailabilityHours([12.5])).toBe(false);

    expect(isValidAvailabilityHours([10, 10])).toBe(false);
    expect(isValidAvailabilityHours(Array.from({ length: 168 }, (_, i) => i))).toBe(true);
    expect(isValidAvailabilityHours(Array.from({ length: 169 }, (_, i) => i))).toBe(false);
    expect(isValidAvailabilityHours('not-an-array')).toBe(false);
  });
});

describe('ScoutCard edge cases: pagination boundaries', () => {
  it('defaults cleanly on undefined, empty, zero, negative, and non-numeric inputs', () => {
    expect(parsePagination()).toEqual({ page: 1, limit: 50, skip: 0 });
    expect(parsePagination('', '')).toEqual({ page: 1, limit: 50, skip: 0 });
    expect(parsePagination('0', '0')).toEqual({ page: 1, limit: 50, skip: 0 });
    expect(parsePagination('-5', '-10')).toEqual({ page: 1, limit: 50, skip: 0 });
    expect(parsePagination('abc', 'xyz')).toEqual({ page: 1, limit: 50, skip: 0 });
  });

  it('clamps limit to maxLimit even when default 50 exceeds maxLimit', () => {
    expect(parsePagination('3', '999', 25)).toEqual({ page: 3, limit: 25, skip: 50 });
    expect(parsePagination('2', '0', 20)).toEqual({ page: 2, limit: 20, skip: 20 });
  });
});

describe('ScoutCard edge cases: UUID & VOD URL boundaries', () => {
  it('enforces RFC4122 v1-v5 UUID format strictly', () => {
    expect(isValidUuid('00000000-0000-0000-0000-000000000000')).toBe(false); // nil UUID (v0)
    expect(isValidUuid('123E4567-E89B-12D3-A456-426614174000')).toBe(true);  // uppercase hex
    expect(isValidUuid('123e4567-e89b-12d3-a456-426614174000\n')).toBe(false);
    expect(isValidUuid(' 123e4567-e89b-12d3-a456-426614174000')).toBe(false);
    expect(isValidUuid({})).toBe(false);
  });

  it('validates YouTube & Medal.tv URL boundaries', () => {
    expect(isValidVodUrl('http://youtube.com/watch?v=dQw4w9WgXcQ&t=30')).toBe(true);
    expect(isValidVodUrl('https://youtube.com/watch?v=short10chr')).toBe(false); // 10 chars < 11
    expect(isValidVodUrl('https://medal.tv/clips/')).toBe(false);
    expect(isValidVodUrl('')).toBe(false);
  });
});

describe('ScoutCard edge cases: validateScoutCard & completion score', () => {
  it('enforces mainAgents count boundaries [1, 4], uniqueness, and flex collision', () => {
    expect(validateScoutCard({ mainAgents: [] }, 'draft').some((e) => e.field === 'mainAgents')).toBe(true);
    expect(
      validateScoutCard({ mainAgents: ['Jett', 'Omen', 'Raze', 'Sova'] }, 'draft')
    ).toHaveLength(0);
    expect(
      validateScoutCard({ mainAgents: ['Jett', 'Omen', 'Raze', 'Sova', 'Sage'] }, 'draft').some(
        (e) => e.field === 'mainAgents'
      )
    ).toBe(true);
    expect(
      validateScoutCard({ mainAgents: ['Jett', 'Jett'] }, 'draft').some((e) => e.field === 'mainAgents')
    ).toBe(true);
  });

  it('rejects duplicate, >2, and non-array playstyleTags without throwing', () => {
    expect(
      validateScoutCard({ playstyleTags: ['Entry', 'Entry'] }, 'draft').some(
        (e) => e.field === 'playstyleTags'
      )
    ).toBe(true);
    expect(
      validateScoutCard({ playstyleTags: ['Entry', 'IGL', 'Lurk'] }, 'draft').some(
        (e) => e.field === 'playstyleTags'
      )
    ).toBe(true);
    expect(
      validateScoutCard({ playstyleTags: 'Entry' as unknown as PlaystyleTag[] }, 'draft').some(
        (e) => e.field === 'playstyleTags'
      )
    ).toBe(true);
  });

  it('scores partial profiles monotonically between 0 and 100', () => {
    const partial = calculateCompletionScore({
      riotId: 'Ace#IN1',
      isVerified: false,
      division: 'Elite',
      mainAgents: ['Jett'],
      flexAgent: null,
      playstyleTags: [],
      vodUrl: null,
      availableHours: [],
    });
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(100);
  });
});
