import { FastifyInstance } from 'fastify';
import { ConfirmMatchStats, snapshotMatchStats, type MatchStatsConfirmationStore, type MatchStatsEditor } from '../../application/confirmMatchStats.js';
import { PreviewMatchStats } from '../../application/previewMatchStats.js';
import { MatchStatsConfirmationRepository } from '../../db/repositories/matchStatsConfirmationRepository.js';
import { matchStatsPreviewRequestSchema } from '../../domain/matchStatsPreview.js';
import { GesdepClient } from '../../gesdep/actions/gesdepClient.js';
import { MatchPreviewError } from '../../shared/errors.js';
import { authenticatedOwner, registerMatchStatsConfirmationRoute } from './matchStatsConfirmation.js';

export interface RegisterMatchStatsPreviewRouteDeps {
  useCase?: Pick<PreviewMatchStats, 'execute'>;
  editor?: MatchStatsEditor;
  confirmationStore?: MatchStatsConfirmationStore;
}

export const registerMatchStatsPreviewRoute = (app: FastifyInstance, deps: RegisterMatchStatsPreviewRouteDeps = {}) => {
  const editor = deps.editor ?? new GesdepClient();
  const store = deps.confirmationStore ?? new MatchStatsConfirmationRepository();
  const useCase = deps.useCase ?? new PreviewMatchStats(editor);

  app.post<{ Params: { teamId: string; matchId: string } }>('/teams/:teamId/matches/:matchId/stats/preview', {
    preHandler: async (request, reply) => app.authenticate(request, reply),
    schema: {
      tags: ['teams', 'stats'],
      summary: 'Vista previa de estadísticas individuales de SoccerTag',
      description: 'Consulta la alineación en vivo sin escribir en Gesdep. Devuelve un previewId para confirmar la propuesta concreta.',
      security: [{ bearerAuth: [] }]
    }
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = matchStatsPreviewRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(issue => ({ path: issue.path, code: issue.code }));
      return reply.code(400).send({ code: 'INVALID_PREVIEW_REQUEST', error: 'Solicitud de vista previa inválida', issues });
    }

    try {
      const { teamId, matchId } = request.params;
      const owner = authenticatedOwner(request);
      const preview = await useCase.execute(teamId, matchId, parsed.data);
      const previewId = await store.issue(owner, snapshotMatchStats(preview));
      return { ...preview, previewId };
    } catch (error) {
      if (error instanceof MatchPreviewError) {
        return reply.code(error.statusCode).send({ code: error.code, error: error.message });
      }
      throw error;
    }
  });
  registerMatchStatsConfirmationRoute(app, new ConfirmMatchStats(editor, store));
};
