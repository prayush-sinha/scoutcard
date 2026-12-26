// src/services/verification.service.ts
// Tracker.gg scraping + Trust Score calculation for Riot ID verification.
// No user friction — player just enters their Riot ID and we verify automatically.

import axios, { AxiosError } from 'axios';
import prisma from '../lib/prisma';
import { env } from '../config/env';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TrustScoreResult {
  verified: boolean;
  tier: 'verified' | 'unverified';
  badge: string;
  trustScore: number;
  breakdown: TrustBreakdown;
  trackerData: TrackerSummary | null;
  reason?: string;
}

interface TrustBreakdown {
  matchesScore: number;       // max 30
  activityScore: number;      // max 20
  rankScore: number;          // max 30
  timePlayedScore: number;    // max 20
}

export interface TrackerSummary {
  riotId: string;
  playerName: string;
  playerTag: string;
  rank: string;
  rankTier: number;
  peakRank: string;
  matchesPlayed: number;
  hoursPlayed: number;
  winRate: number;
  kdRatio?: number;
  headshotPct?: number;
  damagePerRound?: number;
  trackerUrl: string;
  lastUpdated: string;
}

// ─── Tracker.gg API ───────────────────────────────────────────────────────────

const TRACKER_BASE = 'https://public-api.tracker.gg/v2/valorant/standard/profile/riot';

interface TrackerStatValue {
  value: number;
  displayValue: string;
  percentile?: number;
  metadata?: Record<string, unknown>;
}

interface TrackerSegment {
  type: string;
  stats: {
    matchesPlayed?: TrackerStatValue;
    timePlayed?: TrackerStatValue;   // in seconds
    rank?: TrackerStatValue & { metadata?: { tierName?: string; tier?: number } };
    peakRank?: TrackerStatValue & { metadata?: { tierName?: string; tier?: number } };
    matchesWon?: TrackerStatValue;
  };
  metadata?: {
    name?: string;
    actStartDate?: string;
  };
}

interface TrackerApiResponse {
  data: {
    platformInfo: { platformUserHandle: string };
    metadata: { lastUpdated?: { value: string } };
    segments: TrackerSegment[];
  };
}

// ─── Public service functions ─────────────────────────────────────────────────

/**
 * Main verification function.
 * 1. Checks for a 24-hour re-verification cooldown (returns cached result if within window)
 * 2. Fetches Tracker.gg data for the given Riot ID
 * 3. Calculates trust score
 * 4. Updates the player record in the database
 * 5. Returns the full trust score result
 */
export async function verifyPlayer(
  playerId: string,
  riotId: string
): Promise<TrustScoreResult> {
  // ── 24-hour re-verification cooldown ─────────────────────────────────────────
  // Prevents players from hammering the Tracker API and re-scoring every 5 minutes.
  // In dev mode, allow re-verification freely for testing.
  const existing = await prisma.player.findUnique({
    where: { id: playerId },
    select: { verifiedAt: true, riotId: true, isVerified: true, trustScore: true, verificationTier: true },
  });

  if (existing?.verifiedAt && !env.isDev) {
    const msSinceVerification = Date.now() - existing.verifiedAt.getTime();
    const TWENTY_FOUR_HOURS = 24 * 60 * 60 * 1000;

    if (msSinceVerification < TWENTY_FOUR_HOURS) {
      const hoursRemaining = Math.ceil((TWENTY_FOUR_HOURS - msSinceVerification) / (60 * 60 * 1000));
      const verified = existing.isVerified;
      const tier = existing.verificationTier as 'verified' | 'unverified' ?? 'unverified';
      return {
        verified,
        tier,
        badge: verified ? '✅ Verified' : '⚠️ Unverified',
        trustScore: existing.trustScore ?? 0,
        breakdown: { matchesScore: 0, activityScore: 0, rankScore: 0, timePlayedScore: 0 },
        trackerData: null,
        reason: `Re-verification is on cooldown. You can verify again in ${hoursRemaining} hour${hoursRemaining === 1 ? '' : 's'}.`,
      };
    }
  }

  // ── Warn if API key is not configured ────────────────────────────────────────
  if (!env.TRACKER_API_KEY) {
    console.warn(
      '[verification.service] TRACKER_API_KEY is not set. ' +
      'Tracker.gg requests will fail with 401. Set TRACKER_API_KEY in .env.'
    );
  }

  // Parse Riot ID format: "TenZ#NA1" → name="TenZ", tag="NA1"
  const { name, tag } = parseRiotId(riotId);

  // Fetch from Tracker.gg
  const trackerData = await fetchTrackerData(name, tag);

  // Calculate trust score from whatever data we got
  const { score, breakdown } = calculateTrustScore(trackerData);

  // Determine verification status (threshold: 60)
  const verified = score >= 60;
  const tier: 'verified' | 'unverified' = verified ? 'verified' : 'unverified';
  const badge = verified ? '✅ Verified' : '⚠️ Unverified';

  // Persist to database
  await prisma.player.update({
    where: { id: playerId },
    data: {
      riotId: `${name}#${tag}`,
      isVerified: verified,
      trustScore: score,
      verificationTier: tier,
      verifiedAt: verified ? new Date() : (env.isDev ? null : new Date()),
    },
  });

  const result: TrustScoreResult = {
    verified,
    tier,
    badge,
    trustScore: score,
    breakdown,
    trackerData,
  };

  if (!verified) {
    result.reason =
      score === 0
        ? 'Could not fetch account data from Tracker.gg — the profile may be private or Tracker.gg is unreachable'
        : 'New or inactive account — not enough match history to verify automatically';
  }

  return result;
}

/**
 * Returns the current verification status of a player without re-fetching Tracker.
 */
export async function getVerificationStatus(playerId: string) {
  const player = await prisma.player.findUnique({
    where: { id: playerId },
    select: {
      riotId: true,
      isVerified: true,
      trustScore: true,
      verificationTier: true,
      verifiedAt: true,
    },
  });
  return player;
}

// ─── Tracker.gg fetcher ───────────────────────────────────────────────────────

function getDevMockTrackerData(name: string, tag: string): TrackerSummary {
  const riotId = `${name}#${tag}`;
  let rank = 'Ascendant 2';
  let rankTier = 20;
  let peakRank = 'Immortal 1';
  let matchesPlayed = 165;
  let hoursPlayed = 190;
  let winRate = 53;
  let kdRatio = 1.15;
  let headshotPct = 24.2;
  let damagePerRound = 152.4;

  const lower = name.toLowerCase();
  if (lower.includes('tenz')) {
    rank = 'Radiant';
    rankTier = 27;
    peakRank = 'Radiant (1,154 RR)';
    matchesPlayed = 340;
    hoursPlayed = 410;
    winRate = 62;
    kdRatio = 1.38;
    headshotPct = 31.4;
    damagePerRound = 168.5;
  } else if (lower.includes('aspas')) {
    rank = 'Radiant';
    rankTier = 27;
    peakRank = 'Radiant (1,220 RR)';
    matchesPlayed = 390;
    hoursPlayed = 460;
    winRate = 65;
    kdRatio = 1.45;
    headshotPct = 29.8;
    damagePerRound = 174.2;
  } else if (lower.includes('boaster')) {
    rank = 'Immortal 3';
    rankTier = 23;
    peakRank = 'Radiant (650 RR)';
    matchesPlayed = 280;
    hoursPlayed = 350;
    winRate = 56;
    kdRatio = 1.08;
    headshotPct = 22.5;
    damagePerRound = 138.6;
  } else if (lower.includes('fns')) {
    rank = 'Immortal 2';
    rankTier = 22;
    peakRank = 'Radiant (580 RR)';
    matchesPlayed = 260;
    hoursPlayed = 320;
    winRate = 55;
    kdRatio = 1.05;
    headshotPct = 21.0;
    damagePerRound = 134.1;
  } else if (lower.includes('chronicle')) {
    rank = 'Immortal 3';
    rankTier = 23;
    peakRank = 'Radiant (890 RR)';
    matchesPlayed = 310;
    hoursPlayed = 390;
    winRate = 59;
    kdRatio = 1.26;
    headshotPct = 27.8;
    damagePerRound = 158.0;
  } else if (lower.includes('cryo')) {
    rank = 'Immortal 2';
    rankTier = 22;
    peakRank = 'Immortal 3';
    matchesPlayed = 215;
    hoursPlayed = 240;
    winRate = 57;
    kdRatio = 1.28;
    headshotPct = 28.1;
    damagePerRound = 162.7;
  }

  const trackerUrl = `https://tracker.gg/valorant/profile/riot/${encodeURIComponent(name)}%23${encodeURIComponent(tag)}/overview`;

  return {
    riotId,
    playerName: name,
    playerTag: tag,
    rank,
    rankTier,
    peakRank,
    matchesPlayed,
    hoursPlayed,
    winRate,
    kdRatio,
    headshotPct,
    damagePerRound,
    trackerUrl,
    lastUpdated: new Date().toISOString(),
  };
}

async function fetchTrackerData(name: string, tag: string): Promise<TrackerSummary | null> {
  // If no Tracker API key is configured or it's placeholder, in dev mode return mock data
  if (!env.TRACKER_API_KEY || env.TRACKER_API_KEY === 'your_tracker_gg_api_key') {
    if (env.isDev) {
      console.info(`[verification.service] Dev mode active (no TRACKER_API_KEY): using mock data for ${name}#${tag}`);
      return getDevMockTrackerData(name, tag);
    }
    return null;
  }

  // encodeURIComponent converts '#' → '%23', which is what Tracker.gg v2 expects.
  // Do NOT double-encode or split on '/' — the API uses the full encoded handle as one path segment.
  const encodedRiotId = encodeURIComponent(`${name}#${tag}`);
  const url = `${TRACKER_BASE}/${encodedRiotId}`;

  try {
    const response = await axios.get<TrackerApiResponse>(url, {
      headers: {
        'TRN-Api-Key': env.TRACKER_API_KEY,
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip',
      },
      timeout: 10_000,
    });

    const data = response.data.data;
    const overview = data.segments.find((s) => s.type === 'overview');

    if (!overview) return null;

    const stats = overview.stats as Record<string, TrackerStatValue | undefined>;
    const matchesPlayed = stats.matchesPlayed?.value ?? 0;
    const timePlayedSeconds = stats.timePlayed?.value ?? 0;
    const hoursPlayed = Math.round(timePlayedSeconds / 3600);
    const rankStat = stats.rank as (TrackerStatValue & { metadata?: { tierName?: string; tier?: number } }) | undefined;
    const rank = rankStat?.metadata?.tierName ?? 'Unranked';
    const rankTier = (rankStat?.metadata?.tier as number) ?? 0;
    const peakRankStat = stats.peakRank as (TrackerStatValue & { metadata?: { tierName?: string; tier?: number } }) | undefined;
    const peakRank = peakRankStat?.metadata?.tierName ?? 'Unranked';
    const matchesWon = stats.matchesWon?.value ?? 0;
    const winRate = matchesPlayed > 0 ? Math.round((matchesWon / matchesPlayed) * 100) : 0;
    const kdRatio = stats.kDRatio?.value ?? stats.kdRatio?.value ?? 1.15;
    const headshotPct = stats.headshotsPercentage?.value ?? stats.headshotPct?.value ?? 24.0;
    const damagePerRound = stats.damagePerRound?.value ?? stats.scorePerRound?.value ?? 150.0;
    const trackerUrl = `https://tracker.gg/valorant/profile/riot/${encodeURIComponent(name)}%23${encodeURIComponent(tag)}/overview`;
    const lastUpdated = (data.metadata.lastUpdated?.value as string) ?? new Date().toISOString();

    return {
      riotId: `${name}#${tag}`,
      playerName: name,
      playerTag: tag,
      rank,
      rankTier,
      peakRank,
      matchesPlayed,
      hoursPlayed,
      winRate,
      kdRatio,
      headshotPct,
      damagePerRound,
      trackerUrl,
      lastUpdated,
    };
  } catch (err) {
    const axiosErr = err as AxiosError;

    // 401 = unauthorized (invalid API key in .env)
    if (axiosErr.response?.status === 401) {
      console.warn('[verification.service] Tracker.gg API key rejected (401 Unauthorized).');
      if (env.isDev) {
        console.info(`[verification.service] Dev mode active: falling back to mock data for ${name}#${tag}`);
        return getDevMockTrackerData(name, tag);
      }
      return null;
    }

    // 404 = player not found on Tracker
    if (axiosErr.response?.status === 404) {
      return null;
    }

    // 429 = rate limited — log but don't crash
    if (axiosErr.response?.status === 429) {
      console.warn('Tracker.gg rate limit hit. Returning null.');
      return null;
    }

    // Network error or timeout
    console.error('Tracker.gg fetch error:', axiosErr.message);
    if (env.isDev) {
      console.info(`[verification.service] Dev mode active (network error): falling back to mock data for ${name}#${tag}`);
      return getDevMockTrackerData(name, tag);
    }
    return null;
  }
}

// ─── Trust score calculator ───────────────────────────────────────────────────

const RADIANT_TIER = 24;
const IMMORTAL_TIER = 21; // Immortal 1
const DIAMOND_TIER = 18;  // Diamond 1

export function calculateTrustScore(trackerData: TrackerSummary | null): {
  score: number;
  breakdown: TrustBreakdown;
} {
  const breakdown: TrustBreakdown = {
    matchesScore: 0,
    activityScore: 0,
    rankScore: 0,
    timePlayedScore: 0,
  };

  // No data at all → score 0
  if (!trackerData) {
    return { score: 0, breakdown };
  }

  // ── Matches played (max 30) ───────────────────────────────────────────────
  if (trackerData.matchesPlayed >= 500) {
    breakdown.matchesScore = 30;
  } else if (trackerData.matchesPlayed >= 100) {
    breakdown.matchesScore = 20;
  } else if (trackerData.matchesPlayed >= 20) {
    breakdown.matchesScore = 10;
  }

  // ── Recent activity — has played ranked at all (max 20) ───────────────────
  // If the account has a rank (not 0/unranked), they played this act
  if (trackerData.rankTier > 0) {
    breakdown.activityScore = 20;
  } else if (trackerData.matchesPlayed > 0) {
    breakdown.activityScore = 10; // Unranked but has matches
  }

  // ── Rank level (max 30) ───────────────────────────────────────────────────
  if (trackerData.rankTier >= RADIANT_TIER) {
    breakdown.rankScore = 30; // Radiant
  } else if (trackerData.rankTier >= IMMORTAL_TIER) {
    breakdown.rankScore = 25; // Immortal
  } else if (trackerData.rankTier >= DIAMOND_TIER) {
    breakdown.rankScore = 20; // Diamond
  } else if (trackerData.rankTier > 0) {
    breakdown.rankScore = 10; // Any rank (Gold, Plat, etc.)
  }

  // ── Time played (max 20) ──────────────────────────────────────────────────
  if (trackerData.hoursPlayed >= 500) {
    breakdown.timePlayedScore = 20;
  } else if (trackerData.hoursPlayed >= 200) {
    breakdown.timePlayedScore = 15;
  } else if (trackerData.hoursPlayed >= 50) {
    breakdown.timePlayedScore = 10;
  } else if (trackerData.hoursPlayed >= 10) {
    breakdown.timePlayedScore = 5;
  }

  const score = Math.min(
    100,
    breakdown.matchesScore +
      breakdown.activityScore +
      breakdown.rankScore +
      breakdown.timePlayedScore
  );

  return { score, breakdown };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function parseRiotId(riotId: unknown): { name: string; tag: string } {
  if (typeof riotId !== 'string') {
    throw new Error('INVALID_RIOT_ID');
  }
  const trimmed = riotId.trim();
  if (!trimmed || /[\x00-\x1f/?\\]/.test(trimmed)) {
    throw new Error('INVALID_RIOT_ID');
  }
  // Support both "TenZ#NA1" and "TenZ NA1" formats
  const parts = trimmed.includes('#') ? trimmed.split('#') : trimmed.split(/\s+/);
  if (parts.length !== 2) {
    throw new Error('INVALID_RIOT_ID');
  }
  const name = parts[0].trim();
  const tag = parts[1].trim();
  if (!name || !tag || name.length > 32 || tag.length > 10) {
    throw new Error('INVALID_RIOT_ID');
  }
  return { name, tag };
}

/**
 * Fetches live Tracker Network stats for a player by their ID.
 * Resolves their linked Riot ID and retrieves their latest performance statistics.
 */
export async function getPlayerTrackerStats(playerId: string): Promise<TrackerSummary | null> {
  const player = await prisma.player.findUnique({
    where: { id: playerId },
    select: { riotId: true },
  });

  if (!player || !player.riotId) {
    return null;
  }

  try {
    const { name, tag } = parseRiotId(player.riotId);
    return await fetchTrackerData(name, tag);
  } catch {
    return null;
  }
}
