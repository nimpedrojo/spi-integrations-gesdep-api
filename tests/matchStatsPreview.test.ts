import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { PreviewMatchStats } from '../src/application/previewMatchStats.js';
import { LiveMatchPlayer, MatchStatsPreviewRequest } from '../src/domain/matchStatsPreview.js';

const teamId = 'team-demo';
const matchId = 'match-demo';
const season = '2026-27';
const url = `/teams/${teamId}/matches/${matchId}/stats/preview`;
const mapping = { teamId, season, idjug: 'profile-demo', editorPlayerId: '51' };
const livePlayer: LiveMatchPlayer = {
  editorPlayerId: '51',
  shirtNumber: '07',
  name: 'Jugador de prueba',
  current: { minutes: 25, goals: 1, yellowCards: 2, redCards: null }
};
const request: MatchStatsPreviewRequest = {
  source: { matchId: 'replay-demo', revision: 3 },
  season,
  players: [{ playerId: 'replay-p1', confirmedMapping: mapping, stats: {} }]
};
const confirmationStore = {
  issue: vi.fn().mockResolvedValue('4aba6c65-72d5-40f3-b73f-392a4e406764'),
  withMatch: vi.fn()
};

describe('SoccerTag match stats preview', () => {
  it('rejects a synthetic ID explicitly without reading Gesdep', async () => {
    const readLiveMatchAlignment = vi.fn();
    const app = buildServer({ matchStatsPreviewRoute: { useCase: new PreviewMatchStats({ readLiveMatchAlignment }), confirmationStore } });
    try {
      await app.ready();
      const response = await app.inject({
        method: 'POST',
        url: `/teams/${teamId}/matches/${encodeURIComponent(`${teamId}-03/09/2026 - 16:00-Rival-demo`)}/stats/preview`,
        payload: request,
        headers: { authorization: `Bearer ${app.jwt.sign({ sub: 'test' })}` }
      });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'SYNTHETIC_MATCH_ID' });
      expect(readLiveMatchAlignment).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns a read-only preview with confirmed zero, unrounded milliseconds and incomplete counts', async () => {
    const readLiveMatchAlignment = vi.fn().mockResolvedValue([livePlayer]);
    const app = buildServer({ matchStatsPreviewRoute: { useCase: new PreviewMatchStats({ readLiveMatchAlignment }), confirmationStore } });
    try {
      await app.ready();
      const payload: MatchStatsPreviewRequest = {
        ...request,
        source: { ...request.source, unattributed: { yellowCards: 1 } },
        players: [{ ...request.players[0], stats: {
          playedMs: { state: 'confirmed', value: 1872000 },
          goals: { state: 'confirmed', value: 0 },
          yellowCards: { state: 'confirmed', value: 1 },
          redCards: { state: 'unknown' }
        } }]
      };
      const unauthenticated = await app.inject({ method: 'POST', url, payload });
      expect(unauthenticated.statusCode).toBe(401);
      expect(readLiveMatchAlignment).not.toHaveBeenCalled();

      const response = await app.inject({ method: 'POST', url, payload,
        headers: { authorization: `Bearer ${app.jwt.sign({ sub: 'test' })}` } });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(readLiveMatchAlignment).toHaveBeenCalledWith(teamId, matchId, season);
      expect(response.json()).toMatchObject({ target: { teamId, matchId, season }, previewId: expect.any(String) });
      expect(response.json().players[0]).toEqual({
        playerId: 'replay-p1',
        playedMs: 1872000,
        resolution: 'matched',
        gesdepPlayer: { idjug: 'profile-demo', editorPlayerId: '51' },
        fields: {
          minutes: { current: 25, soccerTag: { state: 'confirmed', value: 1872000 }, eligible: false, reason: 'fractionalMinutes' },
          goals: { current: 1, soccerTag: { state: 'confirmed', value: 0 }, eligible: true },
          yellowCards: { current: 2, soccerTag: { state: 'minimumObserved', value: 1 }, eligible: false, reason: 'minimumObserved' },
          redCards: { current: null, soccerTag: { state: 'unknown' }, eligible: false, reason: 'unknown' }
        },
        proposed: { goals: 0 }
      });
    } finally {
      await app.close();
    }
  });

  it('proposes whole minutes and retains omitted and explicitly incomplete fields', async () => {
    const useCase = new PreviewMatchStats({ readLiveMatchAlignment: async () => [livePlayer] });
    const { players: [player] } = await useCase.execute(teamId, matchId, {
      ...request,
      players: [{ ...request.players[0], stats: {
        playedMs: { state: 'confirmed', value: 1800000 },
        yellowCards: { state: 'minimumObserved', value: 0 }
      } }]
    });
    expect(player.playedMs).toBe(1800000);
    expect(player.proposed).toEqual({ minutes: 30 });
    expect(player.fields.goals).toEqual({ current: 1, soccerTag: { state: 'omitted' }, eligible: false, reason: 'omitted' });
    expect(player.fields.yellowCards).toMatchObject({ current: 2, eligible: false, reason: 'minimumObserved' });
  });

  it('rejects an ambiguous or absent alignment row and does not resolve by name or shirt number', async () => {
    const other = { ...livePlayer, editorPlayerId: '52' };
    const reader = { readLiveMatchAlignment: vi.fn().mockResolvedValue([livePlayer, livePlayer, other]) };
    const useCase = new PreviewMatchStats(reader);
    const stats = { goals: { state: 'confirmed', value: 0 } } as const;
    const { players } = await useCase.execute(teamId, matchId, {
      ...request,
      players: [
        { playerId: 'ambiguous', confirmedMapping: mapping, stats },
        { playerId: 'absent', confirmedMapping: { ...mapping, idjug: 'absent-profile', editorPlayerId: '53' }, stats },
        { playerId: 'suggestion', hint: { name: 'Jugador de prueba', shirtNumber: '7' }, stats },
        { playerId: 'old-season', confirmedMapping: { ...mapping, season: '2025-26', editorPlayerId: '52' }, stats }
      ]
    });
    expect(players.map(player => player.resolution)).toEqual(['ambiguous', 'absent', 'ambiguous', 'scopeMismatch']);
    expect(players.every(player => !player.fields.goals.eligible && Object.keys(player.proposed).length === 0)).toBe(true);

    reader.readLiveMatchAlignment.mockResolvedValue([other]);
    const { players: [suggestion] } = await useCase.execute(teamId, matchId, {
      ...request, players: [{ playerId: 'suggestion', hint: { shirtNumber: '7' }, stats }]
    });
    expect(suggestion).toMatchObject({ resolution: 'confirmationRequired', candidates: [{ editorPlayerId: '52' }], proposed: {} });
  });
});
