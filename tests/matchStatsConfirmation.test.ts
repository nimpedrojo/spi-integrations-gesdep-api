import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { LockedMatchStatsConfirmations, MatchStatsConfirmationStore, MatchStatsEditor } from '../src/application/confirmMatchStats.js';
import type { EditableMatchPlayer, MatchStatsConfirmationRecord } from '../src/domain/matchStatsConfirmation.js';
import type { MatchStatsPreviewRequest } from '../src/domain/matchStatsPreview.js';
import { MatchPreviewError } from '../src/shared/errors.js';
import { logger } from '../src/shared/logger.js';

const teamId = 'team-demo';
const matchId = 'match-demo';
const season = '2026-27';
const statsUrl = `/teams/${teamId}/matches/${matchId}/stats`;
const request: MatchStatsPreviewRequest = {
  source: { matchId: 'replay-demo', revision: 3 }, season, players: [{
    playerId: 'replay-player', confirmedMapping: { teamId, season, idjug: 'profile-demo', editorPlayerId: '51' },
    stats: { playedMs: { state: 'confirmed', value: 1800000 }, goals: { state: 'confirmed', value: 0 },
      yellowCards: { state: 'minimumObserved', value: 1 }, redCards: { state: 'unknown' } }
  }]
};

const memoryStore = (): MatchStatsConfirmationStore => {
  const records = new Map<string, MatchStatsConfirmationRecord & { owner: string; key?: string }>();
  const locked: LockedMatchStatsConfirmations = {
    async claim(previewId, owner, key, requestedTeam, requestedMatch) {
      const record = records.get(previewId);
      if (!record || record.owner !== owner) throw new MatchPreviewError('PREVIEW_NOT_FOUND', 'Vista previa no encontrada', 404);
      if (record.snapshot.target.teamId !== requestedTeam || record.snapshot.target.matchId !== requestedMatch) {
        throw new MatchPreviewError('PREVIEW_SCOPE_MISMATCH', 'Otro partido o equipo', 409);
      }
      if ((record.key && record.key !== key) || [...records.values()].some(other =>
        other !== record && other.owner === owner && other.key === key)) {
        throw new MatchPreviewError('IDEMPOTENCY_CONFLICT', 'Clave usada en otra confirmación', 409);
      }
      record.key = key;
      return structuredClone(record);
    },
    async saveProgress(previewId, progress) {
      records.get(previewId)!.progress = structuredClone(progress);
    }
  };
  return {
    async issue(owner, snapshot) {
      const id = randomUUID();
      records.set(id, { owner, snapshot: structuredClone(snapshot), progress: null });
      return id;
    },
    withMatch: async (_matchId, operation) => operation(locked)
  };
};

const apps: Awaited<ReturnType<typeof buildServer>>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  vi.restoreAllMocks();
});

const setup = async () => {
  const live: EditableMatchPlayer = {
    editorPlayerId: '51', rowHandler: 'btnSubmitAli_Click(101)', name: 'Jugador de prueba', shirtNumber: '07',
    current: { minutes: 25, goals: 1, yellowCards: 2, redCards: null }
  };
  const editor = {
    readLiveMatchAlignment: vi.fn<Parameters<MatchStatsEditor['readLiveMatchAlignment']>, ReturnType<MatchStatsEditor['readLiveMatchAlignment']>>()
      .mockImplementation(async () => [structuredClone(live)]),
    readLiveMatchPlayerStats: vi.fn<Parameters<MatchStatsEditor['readLiveMatchPlayerStats']>, ReturnType<MatchStatsEditor['readLiveMatchPlayerStats']>>()
      .mockImplementation(async () => structuredClone(live.current)),
    saveLiveMatchPlayerStats: vi.fn<Parameters<MatchStatsEditor['saveLiveMatchPlayerStats']>, ReturnType<MatchStatsEditor['saveLiveMatchPlayerStats']>>()
      .mockImplementation(async (_target, _player, proposed) => { Object.assign(live.current, proposed); })
  };
  const confirmationStore = memoryStore();
  const start = async () => {
    const app = buildServer({ matchStatsPreviewRoute: { editor, confirmationStore } });
    apps.push(app);
    await app.ready();
    return app;
  };
  let app = await start();
  const headers = (sub = 'test') => ({ authorization: `Bearer ${app.jwt.sign({ sub })}` });
  const preview = async (payload = request) => {
    const response = await app.inject({ method: 'POST', url: `${statsUrl}/preview`, headers: headers(), payload });
    expect(response.statusCode).toBe(200);
    return response.json().previewId as string;
  };
  const confirm = (previewId: string, key = 'operation-demo', sub = 'test') => app.inject({
    method: 'POST', url: `${statsUrl}/confirm`, headers: { ...headers(sub), 'idempotency-key': key }, payload: { previewId }
  });
  return { app, live, editor, preview, confirm, restart: async () => {
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    app = await start();
  } };
};

describe('SoccerTag match stats confirmation', () => {
  it('saves only proposed fields, verifies the values from a new read and replays a completed result', async () => {
    const { editor, live, preview, confirm } = await setup();
    const previewId = await preview();
    expect(editor.saveLiveMatchPlayerStats).not.toHaveBeenCalled();

    const response = await confirm(previewId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ previewId, status: 'verified', source: request.source, target: { teamId, matchId, season }, fields: [
      { playerId: 'replay-player', field: 'minutes', previous: 25, proposed: 30, observed: 30, status: 'verified' },
      { playerId: 'replay-player', field: 'goals', previous: 1, proposed: 0, observed: 0, status: 'verified' }
    ], conflicts: [] });
    expect(editor.saveLiveMatchPlayerStats.mock.calls[0][2]).toEqual({ minutes: 30, goals: 0 });
    expect(live.current).toEqual({ minutes: 30, goals: 0, yellowCards: 2, redCards: null });
    expect(editor.readLiveMatchAlignment).toHaveBeenCalledTimes(2);
    expect(editor.readLiveMatchPlayerStats).toHaveBeenCalledOnce();
    expect((await confirm(previewId)).json()).toEqual(response.json());
    expect(editor.saveLiveMatchPlayerStats).toHaveBeenCalledOnce();
  });

  it('requires a new preview if a value changed before confirmation, even when it equals the proposal', async () => {
    const { editor, live, preview, confirm } = await setup();
    const previewId = await preview();
    live.current.minutes = 30;
    live.current.yellowCards = 3;
    const response = await confirm(previewId);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ status: 'conflict', fields: [
      { field: 'minutes', status: 'conflict', observed: 30 }, { field: 'goals', status: 'pending' }
    ], conflicts: [
      { field: 'minutes', expected: 25, observed: 30 }, { field: 'yellowCards', expected: 2, observed: 3 }
    ] });
    expect(editor.saveLiveMatchPlayerStats).not.toHaveBeenCalled();
  });

  it('persists an uncertain submission and checks it before retrying only the field that is still pending', async () => {
    const { editor, live, preview, confirm, restart } = await setup();
    const previewId = await preview();
    editor.saveLiveMatchPlayerStats.mockImplementationOnce(async () => {
      live.current.minutes = 30;
      throw new Error('Simulated postback timeout');
    });
    editor.readLiveMatchPlayerStats.mockRejectedValueOnce(new Error('Simulated unavailable reread'));
    const first = await confirm(previewId);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ status: 'pendingVerification', fields: [
      { field: 'minutes', status: 'pendingVerification' }, { field: 'goals', status: 'pendingVerification' }
    ] });
    await restart();

    const retry = await confirm(previewId);
    expect(retry.statusCode).toBe(200);
    expect(editor.saveLiveMatchPlayerStats.mock.calls[1][2]).toEqual({ goals: 0 });
    expect(editor.readLiveMatchAlignment.mock.invocationCallOrder[2]).toBeLessThan(editor.saveLiveMatchPlayerStats.mock.invocationCallOrder[1]);
    expect(live.current).toEqual({ minutes: 30, goals: 0, yellowCards: 2, redCards: null });
  });

  it('reports verified, pending and conflicting fields from a partial save', async () => {
    const { editor, live, preview, confirm } = await setup();
    const previewId = await preview({ ...request, players: [{ ...request.players[0], stats: {
      ...request.players[0].stats, redCards: { state: 'confirmed', value: 1 }
    } }] });
    editor.saveLiveMatchPlayerStats.mockImplementationOnce(async () => {
      live.current.minutes = 30;
      live.current.redCards = 2;
    });
    const response = await confirm(previewId);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ status: 'conflict', conflicts: [{ field: 'redCards', expected: null, observed: 2 }], fields: [
      { field: 'minutes', status: 'verified', observed: 30 }, { field: 'goals', status: 'pending', observed: 1 },
      { field: 'redCards', status: 'conflict', previous: null, observed: 2 }
    ] });
    expect((await confirm(previewId)).json()).toEqual(response.json());
    expect(editor.saveLiveMatchPlayerStats).toHaveBeenCalledOnce();
  });

  it.each([true, false])('logs a reread of the unchanged value as pending (save exception: %s)', async (saveFailed) => {
    const { editor, live, preview, confirm } = await setup();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    live.current.minutes = 0;
    const previewId = await preview({ ...request, players: [{ ...request.players[0], stats: {
      playedMs: { state: 'confirmed', value: 60000 }
    } }] });
    editor.saveLiveMatchPlayerStats.mockImplementationOnce(async () => {
      if (saveFailed) throw new Error('private password and player name');
    });

    const response = await confirm(previewId);

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ status: 'pending', fields: [{ field: 'minutes', observed: 0, status: 'pending' }] });
    const trace = editor.saveLiveMatchPlayerStats.mock.calls[0][3];
    expect(trace).toMatchObject({ previewId, attemptId: expect.any(String), playerIndex: 1 });
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ ...trace, stage: 'reread', saveFailed, fields: [
      { field: 'minutes', previous: 0, requested: 1, observed: 0, status: 'pending' }
    ] }), 'Gesdep match confirmation reread');
    if (saveFailed) {
      expect(warn).toHaveBeenCalledWith({ ...trace, stage: 'save', error: { kind: 'unexpectedError' } }, 'Gesdep match confirmation failed');
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
    expect(JSON.stringify([...warn.mock.calls, ...info.mock.calls])).not.toContain('private password and player name');
  });

  it('requires a new preview when the editor detects a change before issuing the postback', async () => {
    const { editor, preview, confirm } = await setup();
    const previewId = await preview();
    editor.saveLiveMatchPlayerStats.mockRejectedValueOnce(new MatchPreviewError('ALIGNMENT_CHANGED', 'La alineación cambió', 409));

    const response = await confirm(previewId);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ status: 'conflict', conflicts: [{ reason: 'playerChangedBeforeSave' }], fields: [
      { field: 'minutes', status: 'pending' }, { field: 'goals', status: 'pending' }
    ] });
    expect(editor.readLiveMatchPlayerStats).not.toHaveBeenCalled();
  });

  it('documents the required JSON body and protects the preview owner and idempotency key', async () => {
    const { app, editor, preview, confirm } = await setup();
    const previewId = await preview();
    const spec = (await app.inject({ url: '/docs/json' })).json();
    expect(spec.paths['/teams/{teamId}/matches/{matchId}/stats/confirm'].post).toMatchObject({
      security: [{ bearerAuth: [] }],
      requestBody: { required: true, content: { 'application/json': { schema: { required: ['previewId'] } } } }
    });
    expect((await app.inject({ method: 'POST', url: `${statsUrl}/confirm`, payload: { previewId } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `${statsUrl}/confirm`,
      headers: { authorization: `Bearer ${app.jwt.sign({ sub: 'test' })}`, 'idempotency-key': 'operation-demo' },
      payload: { previewId, proposed: { minutes: 888 } } })).statusCode).toBe(400);
    expect((await confirm(previewId, 'operation-demo', 'other-user')).statusCode).toBe(404);
    expect(editor.saveLiveMatchPlayerStats).not.toHaveBeenCalled();
    expect((await confirm(previewId)).statusCode).toBe(200);
    expect((await confirm(previewId, 'different-key')).json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await confirm(await preview())).json()).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(editor.saveLiveMatchPlayerStats).toHaveBeenCalledOnce();
  });
});
