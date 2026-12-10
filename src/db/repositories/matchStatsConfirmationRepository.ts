import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { LockedMatchStatsConfirmations, MatchStatsConfirmationStore } from '../../application/confirmMatchStats.js';
import type { ConfirmationProgress, MatchStatsSnapshot } from '../../domain/matchStatsConfirmation.js';
import { MatchPreviewError } from '../../shared/errors.js';
import { db } from '../knex.js';

interface ConfirmationRow {
  preview_id: string;
  owner_hash: string;
  confirmation_key: string | null;
  snapshot_json: MatchStatsSnapshot | string;
  progress_json: ConfirmationProgress | string | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fromJson = <T>(value: T | string): T => typeof value === 'string' ? JSON.parse(value) : value;

export class MatchStatsConfirmationRepository implements MatchStatsConfirmationStore {
  constructor(private readonly knex: Knex = db) {}

  async issue(owner: string, snapshot: MatchStatsSnapshot) {
    const previewId = randomUUID();
    await this.knex<ConfirmationRow>('match_stats_confirmations').insert({
      preview_id: previewId,
      owner_hash: hash(owner),
      snapshot_json: JSON.stringify(snapshot)
    });
    return previewId;
  }

  async withMatch<T>(matchId: string, operation: (store: LockedMatchStatsConfirmations) => Promise<T>): Promise<T> {
    const connection = await this.knex.client.acquireConnection();
    const lockName = hash(`soccertag-match-stats:${matchId}`);
    const confirmations = () => this.knex<ConfirmationRow>('match_stats_confirmations').connection(connection);
    try {
      const [[lock]] = await this.knex.raw('SELECT GET_LOCK(?, 10) AS acquired', [lockName]).connection(connection);
      if (lock.acquired !== 1) {
        throw new MatchPreviewError('MATCH_CONFIRMATION_BUSY', 'El partido tiene una confirmación en curso', 409);
      }
      return await operation({
        claim: async (previewId, owner, key, teamId, expectedMatchId) => {
          const row = await confirmations().where({ preview_id: previewId, owner_hash: hash(owner) }).first();
          if (!row) throw new MatchPreviewError('PREVIEW_NOT_FOUND', 'No se encontró la vista previa', 404);
          const snapshot = fromJson(row.snapshot_json);
          if (snapshot.target.teamId !== teamId || snapshot.target.matchId !== expectedMatchId) {
            throw new MatchPreviewError('PREVIEW_SCOPE_MISMATCH', 'La vista previa pertenece a otro partido o equipo', 409);
          }

          const confirmationKey = hash(JSON.stringify([owner, key]));
          const conflict = () => new MatchPreviewError('IDEMPOTENCY_CONFLICT',
            'Usa la misma combinación de vista previa y clave de idempotencia para reintentar', 409);
          if (row.confirmation_key && row.confirmation_key !== confirmationKey) throw conflict();
          if (!row.confirmation_key) {
            try {
              await confirmations().where({ preview_id: previewId }).update({ confirmation_key: confirmationKey });
            } catch (error) {
              if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict();
              throw error;
            }
          }
          return { snapshot, progress: fromJson(row.progress_json) };
        },
        saveProgress: async (previewId, progress) => {
          await confirmations().where({ preview_id: previewId }).update({ progress_json: JSON.stringify(progress) });
        }
      });
    } finally {
      try {
        await this.knex.raw('SELECT RELEASE_LOCK(?)', [lockName]).connection(connection);
      } catch {
        // A pooled connection must never be reused while it may still own the lock.
        await this.knex.client.destroyRawConnection(connection);
      } finally {
        await this.knex.client.releaseConnection(connection);
      }
    }
  }
}
