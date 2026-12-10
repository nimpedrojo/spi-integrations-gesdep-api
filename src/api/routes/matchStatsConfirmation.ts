import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfirmMatchStats } from '../../application/confirmMatchStats.js';
import { matchStatFields } from '../../domain/matchStatsPreview.js';
import { AuthError, MatchPreviewError } from '../../shared/errors.js';

export const authenticatedOwner = (request: FastifyRequest): string => {
  const subject = (request.user as { sub?: unknown })?.sub;
  if (typeof subject !== 'string' || subject.length === 0) throw new AuthError('El token no identifica al usuario de la API');
  return subject;
};

const currentValue = { anyOf: [{ type: 'integer' }, { type: 'string', nullable: true }] };
const statField = { type: 'string', enum: matchStatFields };
const resultSchema = {
  type: 'object',
  required: ['previewId', 'source', 'target', 'status', 'fields', 'conflicts'],
  properties: {
    previewId: { type: 'string', format: 'uuid' },
    source: {
      type: 'object', required: ['matchId', 'revision'], additionalProperties: true,
      properties: { matchId: { type: 'string' }, revision: { type: 'integer' } }
    },
    target: {
      type: 'object', required: ['teamId', 'matchId', 'season'],
      properties: { teamId: { type: 'string' }, matchId: { type: 'string' }, season: { type: 'string' } }
    },
    status: { type: 'string', enum: ['verified', 'pending', 'pendingVerification', 'conflict'] },
    fields: {
      type: 'array', items: {
        type: 'object', required: ['playerId', 'field', 'previous', 'proposed', 'status'], properties: {
          playerId: { type: 'string' }, field: statField, previous: currentValue, proposed: { type: 'integer' },
          status: { type: 'string', enum: ['pending', 'pendingVerification', 'verified', 'conflict'] }, observed: currentValue
        }
      }
    },
    conflicts: {
      type: 'array', items: {
        type: 'object', required: ['reason'], properties: {
          playerId: { type: 'string' }, field: statField, expected: currentValue, observed: currentValue,
          reason: { type: 'string', enum: ['playerUnavailable', 'valueChanged', 'matchUnavailable', 'playerChangedBeforeSave'] }
        }
      }
    }
  }
};
const errorSchema = {
  type: 'object', required: ['code', 'error'], properties: { code: { type: 'string' }, error: { type: 'string' } }
};

export const registerMatchStatsConfirmationRoute = (app: FastifyInstance, useCase: Pick<ConfirmMatchStats, 'execute'>) => {
  app.post<{ Params: { teamId: string; matchId: string }; Body: { previewId: string }; Headers: { 'idempotency-key': string } }>(
    '/teams/:teamId/matches/:matchId/stats/confirm', {
      onRequest: async (request, reply) => app.authenticate(request, reply),
      attachValidation: true,
      schema: {
        tags: ['teams', 'stats'],
        summary: 'Confirma una vista previa de estadísticas individuales de SoccerTag',
        description: 'Aplica los campos propuestos en la vista previa del usuario autenticado y relee Gesdep para verificarlos. ' +
          'Reintenta un 202 con el mismo previewId y la misma Idempotency-Key. Tras un conflicto de datos, genera otra vista previa con una clave nueva.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object', required: ['teamId', 'matchId'], properties: { teamId: { type: 'string' }, matchId: { type: 'string' } }
        },
        headers: {
          type: 'object', required: ['idempotency-key'], properties: {
            'idempotency-key': { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$',
              description: 'Clave única por usuario y confirmación. Reutilízala con el mismo previewId al reintentar.' }
          }
        },
        body: {
          type: 'object', required: ['previewId'], maxProperties: 1, additionalProperties: false,
          properties: { previewId: { type: 'string', format: 'uuid', description: 'Identificador devuelto por POST /stats/preview' } },
          examples: [{ previewId: '4aba6c65-72d5-40f3-b73f-392a4e406764' }]
        },
        response: {
          200: { ...resultSchema, description: 'Todos los campos propuestos se han verificado en Gesdep' },
          202: { ...resultSchema, description: 'Quedan cambios pendientes o pendientes de verificación. Reintenta con la misma clave.' },
          400: { ...errorSchema, description: 'JSON o clave de idempotencia inválidos' },
          401: { type: 'object', description: 'El token Bearer falta o es inválido', properties: { error: { type: 'string' } } },
          404: { ...errorSchema, description: 'Vista previa no encontrada para el usuario autenticado' },
          409: { anyOf: [resultSchema, errorSchema], description: 'Datos desactualizados, bloqueo activo o desacuerdo de alcance o idempotencia' }
        }
      }
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (request.validationError) {
        return reply.code(400).send({ code: 'INVALID_CONFIRMATION_REQUEST', error: 'Incluye previewId y una Idempotency-Key válida' });
      }
      const { teamId, matchId } = request.params;
      try {
        const result = await useCase.execute(teamId, matchId, authenticatedOwner(request), request.body.previewId,
          request.headers['idempotency-key']);
        return reply.code(result.status === 'verified' ? 200 : result.status === 'conflict' ? 409 : 202).send(result);
      } catch (error) {
        if (error instanceof MatchPreviewError) return reply.code(error.statusCode).send({ code: error.code, error: error.message });
        throw error;
      }
    }
  );
};
