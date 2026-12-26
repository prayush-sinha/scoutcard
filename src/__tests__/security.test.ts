// src/__tests__/security.test.ts
// Security, authentication, authorization (IDOR), and boundary tests for ScoutCard.

interface MockDelegate {
  [method: string]: jest.Mock;
}

interface MockPrismaClient {
  player: MockDelegate;
  team: MockDelegate;
  application: MockDelegate;
  applicationStatusHistory: MockDelegate;
  notification: MockDelegate;
  $transaction: jest.Mock;
}

const mockPrisma: MockPrismaClient = {
  player: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  team: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  application: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  applicationStatusHistory: {
    create: jest.fn(),
    findMany: jest.fn(),
  },
  notification: {
    create: jest.fn(),
  },
  $transaction: jest.fn(
    async (cb: (tx: MockPrismaClient) => Promise<unknown>): Promise<unknown> => cb(mockPrisma)
  ),
};

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../app';
import { env } from '../config/env';
import { validateTeamInput } from '../services/team.service';
import { parseRiotId, calculateTrustScore, TrackerSummary } from '../services/verification.service';
import {
  submitApplication,
  updateStatus,
  getStatusHistory,
  withdrawApplication,
} from '../services/application.service';

const app = createApp();

const PLAYER_UUID = '123e4567-e89b-42d3-a456-426614174001';
const CAPTAIN_UUID = '123e4567-e89b-42d3-a456-426614174002';
const ATTACKER_UUID = '123e4567-e89b-42d3-a456-426614174003';
const TEAM_UUID = '123e4567-e89b-42d3-a456-426614174010';
const APP_UUID = '123e4567-e89b-42d3-a456-426614174020';

function mintValidToken(userId = PLAYER_UUID) {
  return jwt.sign({ userId, discordId: '999888777' }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: '15m',
  });
}

describe('ScoutCard Security: HTTP Headers, Payload Limits & JWT Hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('enforces Helmet security headers and rejects >100KB JSON body DoS with 413', async () => {
    const res404 = await request(app).get('/api/v1/unknown-endpoint');
    expect(res404.status).toBe(404);
    expect(res404.headers['x-content-type-options']).toBe('nosniff');
    expect(res404.headers['x-frame-options']).toBeDefined();

    const oversized = { bio: 'x'.repeat(120 * 1024) };
    const res413 = await request(app)
      .post('/api/v1/teams')
      .set('Authorization', `Bearer ${mintValidToken()}`)
      .send(oversized);
    expect(res413.status).toBe(413);
  });

  it('rejects alg:none, wrong secret, expired token, non-UUID userId, JSON cookie object, and blank Bearer', async () => {
    // 1. Unsigned alg:none token
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ userId: PLAYER_UUID, discordId: '1' })).toString('base64url');
    const algNone = `${header}.${body}.`;
    const r1 = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${algNone}`);
    expect(r1.status).toBe(401);

    // 2. Wrong secret
    const wrongSig = jwt.sign({ userId: PLAYER_UUID, discordId: '1' }, 'wrong-secret-key');
    const r2 = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${wrongSig}`);
    expect(r2.status).toBe(401);

    // 3. Expired token
    const expired = jwt.sign({ userId: PLAYER_UUID, discordId: '1' }, env.JWT_SECRET, {
      expiresIn: -10,
    });
    const r3 = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(r3.status).toBe(401);
    expect(r3.body.error).toMatch(/expired/i);

    // 4. Valid signature with SQLi / non-UUID userId payload
    const forgedPayload = jwt.sign({ userId: "' OR 1=1 --", discordId: '1' }, env.JWT_SECRET);
    const r4 = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${forgedPayload}`);
    expect(r4.status).toBe(401);

    // 5. cookie-parser JSON object cookie j:{"a":1} must not 500
    const r5 = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', ['token=j%3A%7B%22a%22%3A1%7D']);
    expect(r5.status).toBe(401);

    // 6. Empty Bearer whitespace
    const r6 = await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer    ');
    expect(r6.status).toBe(401);
  });

  it('accepts valid HS256 UUID JWT on protected /api/v1/auth/me', async () => {
    mockPrisma.player.findUnique.mockResolvedValueOnce({
      id: PLAYER_UUID,
      discordId: '999888777',
      discordUsername: 'Ace',
    });

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${mintValidToken(PLAYER_UUID)}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(PLAYER_UUID);
  });

  it('handles OAuth callback HPP query arrays (?code[]=a&code[]=b) without 500 crash', async () => {
    const res = await request(app).get(
      '/api/v1/auth/discord/callback?code[]=a&code[]=b&state[]=x&state[]=y'
    );
    // Either 503 if Discord env creds unset or 302 redirect to /auth/error — never 500
    expect([302, 503]).toContain(res.status);
  });
});

describe('ScoutCard Security & Boundaries: Team & Riot ID Validation', () => {
  it('validateTeamInput safely rejects non-string names, >50-char names, duplicate roles, and non-boolean recruiting flag', () => {
    // Non-string name previously threw TypeError: input.name.trim is not a function
    const nonStr = validateTeamInput({ name: 12345 as unknown as string }, 'create');
    expect(nonStr.some((e) => e.field === 'name')).toBe(true);

    const nullName = validateTeamInput({ name: null as unknown as string }, 'update');
    expect(nullName.some((e) => e.field === 'name')).toBe(true);

    const longName = validateTeamInput({ name: 'T'.repeat(51) }, 'create');
    expect(longName.some((e) => e.field === 'name')).toBe(true);

    const dupRoles = validateTeamInput(
      { name: 'Sentinels', recruitingRoles: ['Duelist', 'Duelist'] },
      'create'
    );
    expect(dupRoles.some((e) => e.field === 'recruitingRoles')).toBe(true);

    const badBool = validateTeamInput(
      { name: 'Sentinels', isActivelyRecruiting: 'yes' as unknown as boolean },
      'update'
    );
    expect(badBool.some((e) => e.field === 'isActivelyRecruiting')).toBe(true);
  });

  it('parseRiotId blocks whitespace-only "# ", non-strings, control/path chars, and oversized handles', () => {
    expect(parseRiotId('TenZ#NA1')).toEqual({ name: 'TenZ', tag: 'NA1' });
    expect(parseRiotId('SEN TenZ#NA1')).toEqual({ name: 'SEN TenZ', tag: 'NA1' });
    expect(parseRiotId('Boaster EUW')).toEqual({ name: 'Boaster', tag: 'EUW' });

    expect(() => parseRiotId('   #   ')).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId(null)).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId(12345)).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId('tenz/../../admin#NA1')).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId('a#b#c')).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId(`${'A'.repeat(33)}#NA1`)).toThrow('INVALID_RIOT_ID');
    expect(() => parseRiotId(`TenZ#${'1'.repeat(11)}`)).toThrow('INVALID_RIOT_ID');
  });

  it('calculateTrustScore enforces 0, threshold 60, and max-100 cap boundaries', () => {
    expect(calculateTrustScore(null).score).toBe(0);

    const baseTracker: TrackerSummary = {
      riotId: 'Ace#IN1',
      playerName: 'Ace',
      playerTag: 'IN1',
      rank: 'Diamond 1',
      rankTier: 18,      // 20 pts rank + 20 pts activity = 40
      peakRank: 'Diamond 2',
      matchesPlayed: 20, // +10 = 50
      hoursPlayed: 50,   // +10 = 60 (exact verified boundary)
      winRate: 51,
      trackerUrl: 'https://tracker.gg',
      lastUpdated: new Date().toISOString(),
    };
    expect(calculateTrustScore(baseTracker).score).toBe(60);
    expect(calculateTrustScore({ ...baseTracker, hoursPlayed: 49 }).score).toBe(55);

    const maxTracker = {
      ...baseTracker,
      rankTier: 27,
      matchesPlayed: 9999,
      hoursPlayed: 9999,
    };
    expect(calculateTrustScore(maxTracker).score).toBe(100);
  });
});

describe('ScoutCard Security: Application IDOR, Self-Apply & Kanban State Machine', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks captain self-application (400), duplicate application (409), and >500-char messages (400)', async () => {
    const tooLong = await submitApplication(PLAYER_UUID, TEAM_UUID, 'm'.repeat(501));
    expect(tooLong).toMatchObject({ success: false, status: 400 });

    mockPrisma.team.findUnique.mockResolvedValueOnce({ id: TEAM_UUID, captainId: CAPTAIN_UUID });
    const selfApply = await submitApplication(CAPTAIN_UUID, TEAM_UUID, 'Let me in');
    expect(selfApply).toMatchObject({ success: false, status: 400 });

    mockPrisma.team.findUnique.mockResolvedValueOnce({ id: TEAM_UUID, captainId: CAPTAIN_UUID });
    mockPrisma.application.findUnique.mockResolvedValueOnce({ id: APP_UUID });
    const dupApply = await submitApplication(PLAYER_UUID, TEAM_UUID, 'Applying again');
    expect(dupApply).toMatchObject({ success: false, status: 409 });
  });

  it('enforces captain-only authorization (403), Kanban transition rules (400), and reason max length', async () => {
    // Non-captain IDOR attempt -> 403
    mockPrisma.application.findUnique.mockResolvedValueOnce({
      id: APP_UUID,
      playerId: PLAYER_UUID,
      teamId: TEAM_UUID,
      status: 'Applied',
      team: { id: TEAM_UUID, captainId: CAPTAIN_UUID },
    });
    await expect(
      updateStatus({ applicationId: APP_UUID, newStatus: 'Reviewed', changedBy: ATTACKER_UUID })
    ).rejects.toMatchObject({ statusCode: 403 });

    // Terminal state Accepted -> Applied blocked with 400
    mockPrisma.application.findUnique.mockResolvedValueOnce({
      id: APP_UUID,
      playerId: PLAYER_UUID,
      teamId: TEAM_UUID,
      status: 'Accepted',
      team: { id: TEAM_UUID, captainId: CAPTAIN_UUID },
    });
    await expect(
      updateStatus({ applicationId: APP_UUID, newStatus: 'Applied', changedBy: CAPTAIN_UUID })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Direct jump Applied -> Accepted blocked with 400 (must go via Reviewed or Trialing)
    mockPrisma.application.findUnique.mockResolvedValueOnce({
      id: APP_UUID,
      playerId: PLAYER_UUID,
      teamId: TEAM_UUID,
      status: 'Applied',
      team: { id: TEAM_UUID, captainId: CAPTAIN_UUID },
    });
    await expect(
      updateStatus({ applicationId: APP_UUID, newStatus: 'Accepted', changedBy: CAPTAIN_UUID })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Oversized >500-char reason rejected before DB query
    await expect(
      updateStatus({
        applicationId: APP_UUID,
        newStatus: 'Rejected',
        changedBy: CAPTAIN_UUID,
        reason: 'r'.repeat(501),
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('enforces IDOR protection on getStatusHistory and withdrawApplication', async () => {
    mockPrisma.application.findUnique.mockResolvedValueOnce({
      playerId: PLAYER_UUID,
      team: { captainId: CAPTAIN_UUID },
    });
    await expect(getStatusHistory(APP_UUID, ATTACKER_UUID)).rejects.toMatchObject({
      statusCode: 403,
    });

    mockPrisma.application.findUnique.mockResolvedValueOnce({
      id: APP_UUID,
      playerId: PLAYER_UUID,
    });
    const hijackWithdraw = await withdrawApplication(APP_UUID, ATTACKER_UUID);
    expect(hijackWithdraw).toMatchObject({ success: false, status: 403 });
  });
});
