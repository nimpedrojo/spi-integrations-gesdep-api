import { randomUUID } from 'node:crypto';
import type {
  ConfirmationField, ConfirmationProgress, EditableMatchPlayer, MatchStatsConfirmationRecord, MatchStatsSnapshot, MatchStatsTarget
} from '../domain/matchStatsConfirmation.js';
import { matchStatFields, type CurrentMatchStats, type ProposedMatchStats } from '../domain/matchStatsPreview.js';
import { MatchPreviewError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { safeStatValue, summarizeMatchStatsError, type MatchStatsSaveTrace } from '../shared/matchStatsDiagnostics.js';
import type { LiveMatchAlignmentReader, PreviewMatchStats } from './previewMatchStats.js';

const isMatchConflict = (error: unknown): error is MatchPreviewError =>
  error instanceof MatchPreviewError && (error.statusCode === 404 || error.statusCode === 409);

export interface LiveMatchStatsSession {
  readAlignment(): Promise<EditableMatchPlayer[]>;
  readPlayerStats(player: EditableMatchPlayer): Promise<CurrentMatchStats>;
  savePlayerStats(player: EditableMatchPlayer, proposed: ProposedMatchStats, trace?: MatchStatsSaveTrace): Promise<void>;
}

export interface MatchStatsEditor extends LiveMatchAlignmentReader {
  withLiveMatch<T>(target: MatchStatsTarget, operation: (match: LiveMatchStatsSession) => Promise<T>): Promise<T>;
}

export interface LockedMatchStatsConfirmations {
  claim(previewId: string, owner: string, key: string, teamId: string, matchId: string): Promise<MatchStatsConfirmationRecord>;
  saveProgress(previewId: string, progress: ConfirmationProgress): Promise<void>;
}

export interface MatchStatsConfirmationStore {
  issue(owner: string, snapshot: MatchStatsSnapshot): Promise<string>;
  withMatch<T>(matchId: string, operation: (store: LockedMatchStatsConfirmations) => Promise<T>): Promise<T>;
}

export const snapshotMatchStats = (preview: Awaited<ReturnType<PreviewMatchStats['execute']>>): MatchStatsSnapshot => ({
  source: preview.source,
  target: preview.target,
  players: preview.players.flatMap(player => {
    if (!('gesdepPlayer' in player)) return [];
    const { minutes, goals, yellowCards, redCards } = player.fields;
    return [{
      playerId: player.playerId,
      gesdepPlayer: player.gesdepPlayer,
      current: { minutes: minutes.current, goals: goals.current, yellowCards: yellowCards.current, redCards: redCards.current },
      proposed: player.proposed
    }];
  })
});

const pendingProgress = (snapshot: MatchStatsSnapshot): ConfirmationProgress => ({
  fields: snapshot.players.flatMap(player => matchStatFields.flatMap((field): ConfirmationField[] => {
    const proposed = player.proposed[field];
    return proposed === undefined ? [] : [{
      playerId: player.playerId, field, previous: player.current[field], proposed, status: 'pending'
    }];
  })),
  conflicts: []
});

const observe = (progress: ConfirmationProgress, entry: ConfirmationField, value: ConfirmationField['previous']) => {
  const expected = entry.status === 'verified' ? entry.proposed : entry.previous;
  entry.observed = value;
  if (value === entry.proposed && (entry.status !== 'pending' || value === entry.previous)) {
    entry.status = 'verified';
  } else if (value === entry.previous && entry.status !== 'verified') {
    entry.status = 'pending';
  } else {
    entry.status = 'conflict';
    progress.conflicts.push({ playerId: entry.playerId, field: entry.field, reason: 'valueChanged', expected, observed: value });
  }
};

export class ConfirmMatchStats {
  constructor(private readonly editor: MatchStatsEditor, private readonly store: MatchStatsConfirmationStore) {}

  async execute(teamId: string, matchId: string, owner: string, previewId: string, key: string) {
    return this.store.withMatch(matchId, async store => {
      const { snapshot, progress: saved } = await store.claim(previewId, owner, key, teamId, matchId);
      const progress = saved ?? pendingProgress(snapshot);
      const result = () => ({
        previewId,
        source: snapshot.source,
        target: snapshot.target,
        status: progress.terminal ?? (progress.fields.some(field => field.status === 'pendingVerification')
          ? 'pendingVerification' as const : 'pending' as const),
        fields: progress.fields,
        conflicts: progress.conflicts
      });
      const finish = async (terminal: NonNullable<ConfirmationProgress['terminal']>) => {
        progress.terminal = terminal;
        await store.saveProgress(previewId, progress);
        return result();
      };
      if (progress.terminal) return result();

      const { target } = snapshot;
      const attempt = { previewId, attemptId: randomUUID() };
      const readFailed = (stage: 'openMatch' | 'readAlignment', started: number, error: unknown) => {
        logger.warn({ ...attempt, stage, elapsedMs: Date.now() - started,
          error: summarizeMatchStatsError(error) }, 'Gesdep match confirmation failed');
        if (isMatchConflict(error)) {
          // A prior submission may still need verification if the match is no longer readable.
          if (progress.fields.some(field => field.status === 'pendingVerification')) return result();
          progress.conflicts.push({ reason: 'matchUnavailable' });
          return finish('conflict');
        }
        return result();
      };

      const openStarted = Date.now();
      let opened = false;
      try {
        return await this.editor.withLiveMatch(target, async match => {
          opened = true;
          logger.info({ ...attempt, stage: 'openMatch', elapsedMs: Date.now() - openStarted }, 'Gesdep match confirmation opened');
          const readStarted = Date.now();
          let rows: EditableMatchPlayer[];
          try {
            rows = await match.readAlignment();
          } catch (error) {
            return readFailed('readAlignment', readStarted, error);
          }
          logger.info({ ...attempt, stage: 'readAlignment', elapsedMs: Date.now() - readStarted }, 'Gesdep match confirmation read');

          const livePlayers = new Map<string, { live: EditableMatchPlayer; playerIndex: number }>();
          for (const [index, player] of snapshot.players.entries()) {
            const matches = rows.filter(row => row.editorPlayerId === player.gesdepPlayer.editorPlayerId);
            const fields = progress.fields.filter(field => field.playerId === player.playerId);
            if (matches.length !== 1) {
              for (const field of fields) {
                field.status = 'conflict';
                delete field.observed;
              }
              progress.conflicts.push({ playerId: player.playerId, reason: 'playerUnavailable' });
              continue;
            }

            const [live] = matches;
            livePlayers.set(player.playerId, { live, playerIndex: index + 1 });
            for (const field of matchStatFields) {
              const entry = fields.find(entry => entry.field === field);
              if (entry) observe(progress, entry, live.current[field]);
              else if (live.current[field] !== player.current[field]) {
                progress.conflicts.push({ playerId: player.playerId, field, reason: 'valueChanged',
                  expected: player.current[field], observed: live.current[field] });
              }
            }
          }
          if (progress.conflicts.length > 0) return finish('conflict');

          for (const [playerId, { live, playerIndex }] of livePlayers) {
            const pending = progress.fields.filter(field => field.playerId === playerId && field.status === 'pending');
            if (pending.length === 0) continue;

            const proposed: ProposedMatchStats = {};
            for (const entry of pending) {
              proposed[entry.field] = entry.proposed;
              entry.status = 'pendingVerification';
              delete entry.observed;
            }
            // Commit the journal before the external submission. A process crash leaves a verifiable state.
            await store.saveProgress(previewId, progress);
            const trace = { ...attempt, playerIndex };
            let saveFailed = false;
            try {
              await match.savePlayerStats(live, proposed, trace);
            } catch (error) {
              saveFailed = true;
              logger.warn({ ...trace, stage: 'save', error: summarizeMatchStatsError(error) }, 'Gesdep match confirmation failed');
              if (isMatchConflict(error)) {
                for (const entry of pending) entry.status = 'pending';
                progress.conflicts.push(error.code === 'ALIGNMENT_CHANGED'
                  ? { playerId, reason: 'playerChangedBeforeSave' }
                  : { reason: 'matchUnavailable' });
                return finish('conflict');
              }
              // The click or the response can fail after Gesdep has accepted the postback.
            }

            const rereadStarted = Date.now();
            let current: CurrentMatchStats;
            try {
              current = await match.readPlayerStats(live);
            } catch (error) {
              logger.warn({ ...trace, stage: 'reread', elapsedMs: Date.now() - rereadStarted, saveFailed, status: 'pendingVerification',
                error: summarizeMatchStatsError(error) }, 'Gesdep match confirmation failed');
              return result();
            }
            for (const field of matchStatFields) {
              const entry = pending.find(entry => entry.field === field);
              if (entry) observe(progress, entry, current[field]);
              else if (current[field] !== live.current[field]) {
                progress.conflicts.push({ playerId, field, reason: 'valueChanged', expected: live.current[field], observed: current[field] });
              }
            }
            logger.info({ ...trace, stage: 'reread', elapsedMs: Date.now() - rereadStarted, saveFailed, fields: pending.map(entry => ({
              field: entry.field, previous: safeStatValue(entry.previous), requested: entry.proposed,
              observed: safeStatValue(current[entry.field]), status: entry.status
            })) }, 'Gesdep match confirmation reread');
            if (progress.conflicts.length > 0) return finish('conflict');
            await store.saveProgress(previewId, progress);
            if (pending.some(field => field.status !== 'verified')) return result();
          }
          return finish('verified');
        });
      } catch (error) {
        if (opened) throw error;
        return readFailed('openMatch', openStarted, error);
      }
    });
  }
}
