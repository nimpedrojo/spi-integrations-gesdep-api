import {
  CurrentMatchStats, LiveMatchPlayer, MatchStatField, matchStatFields, MatchStatsPreviewRequest,
  PlayerResolution, PreviewField, PreviewStat
} from '../domain/matchStatsPreview.js';
import { MatchPreviewError } from '../shared/errors.js';

export interface LiveMatchAlignmentReader {
  readLiveMatchAlignment(teamId: string, matchId: string, season: string): Promise<LiveMatchPlayer[]>;
}

type PlayerRequest = MatchStatsPreviewRequest['players'][number];

const statFields = {
  minutes: 'playedMs',
  goals: 'goals',
  yellowCards: 'yellowCards',
  redCards: 'redCards'
} as const;
const normalizeName = (value: string) => value.normalize('NFD').replace(/\p{Diacritic}/gu, '')
  .toLowerCase().replace(/\s+/g, ' ').trim();
const normalizeShirt = (value: string) => value.trim().replace(/^0+(?=\d+$)/, '');

const suggestCandidates = (hint: PlayerRequest['hint'], rows: LiveMatchPlayer[]) => {
  const name = normalizeName(hint?.name ?? '');
  const shirt = normalizeShirt(hint?.shirtNumber ?? '');
  if (!name && !shirt) return [];

  return rows.filter(row => {
    const names = [row.name, ...row.name.split(/\s+-\s+/)].map(normalizeName);
    return (!name || names.includes(name)) && (!shirt || normalizeShirt(row.shirtNumber) === shirt);
  });
};

const previewField = (
  field: MatchStatField,
  current: CurrentMatchStats[MatchStatField],
  soccerTag: PreviewStat,
  resolution: PlayerResolution
): { result: PreviewField; proposed?: number } => {
  const result = { current, soccerTag, eligible: false };
  if (resolution !== 'matched') return { result: { ...result, reason: resolution } };
  if (soccerTag.state !== 'confirmed') return { result: { ...result, reason: soccerTag.state } };
  if (field === 'minutes' && soccerTag.value % 60000 !== 0) {
    return { result: { ...result, reason: 'fractionalMinutes' } };
  }
  if (typeof current === 'string') return { result: { ...result, reason: 'unrecognizedCurrentValue' } };

  const proposed = field === 'minutes' ? soccerTag.value / 60000 : soccerTag.value;
  const limit = field === 'minutes' || field === 'goals' ? 999 : 9;
  if (proposed > limit) return { result: { ...result, reason: 'unsupportedValue' } };
  return { result: { ...result, eligible: true }, proposed };
};

export class PreviewMatchStats {
  constructor(private readonly reader: LiveMatchAlignmentReader) {}

  async execute(teamId: string, matchId: string, request: MatchStatsPreviewRequest) {
    // The existing list falls back to `<teamId>-<kickoffAt>-<opponentName>`.
    const syntheticPrefix = `${teamId}-`;
    if (matchId.startsWith(syntheticPrefix) && matchId.slice(syntheticPrefix.length).includes('-')) {
      throw new MatchPreviewError('SYNTHETIC_MATCH_ID', 'La vista previa requiere un idp real de Gesdep', 422);
    }
    if (new Set(request.players.map(player => player.playerId)).size !== request.players.length) {
      throw new MatchPreviewError('DUPLICATE_SOURCE_PLAYER', 'El jugador de SoccerTag está repetido en la solicitud', 400);
    }

    const { season, source } = request;
    const rows = await this.reader.readLiveMatchAlignment(teamId, matchId, season);
    const inScope = (mapping: NonNullable<PlayerRequest['confirmedMapping']>) =>
      mapping.teamId === teamId && mapping.season === season;
    const scopedMappings = request.players.flatMap(player => {
      const mapping = player.confirmedMapping;
      return mapping && inScope(mapping) ? [{ playerId: player.playerId, ...mapping }] : [];
    });

    const players = request.players.map(player => {
      const mapping = player.confirmedMapping;
      const matches = mapping ? rows.filter(row => row.editorPlayerId === mapping.editorPlayerId) : [];
      const candidates = suggestCandidates(player.hint, rows);
      let resolution: PlayerResolution;
      if (!mapping) {
        resolution = candidates.length > 1 ? 'ambiguous' : 'confirmationRequired';
      } else if (!inScope(mapping)) {
        resolution = 'scopeMismatch';
      } else if (matches.length > 1 || scopedMappings.some(other => other.playerId !== player.playerId &&
        (other.editorPlayerId === mapping.editorPlayerId || other.idjug === mapping.idjug))) {
        resolution = 'ambiguous';
      } else {
        resolution = matches.length === 1 ? 'matched' : 'absent';
      }

      const current = resolution === 'matched' ? matches[0].current : undefined;
      const proposed: Partial<Record<MatchStatField, number>> = {};
      const fieldPreviews = {} as Record<MatchStatField, PreviewField>;
      for (const field of matchStatFields) {
        const input = player.stats[statFields[field]] ?? { state: 'omitted' };
        const hasUnattributed = field !== 'minutes' && (source.unattributed?.[field] ?? 0) > 0;
        const stat: PreviewStat = hasUnattributed && input.state === 'confirmed'
          ? { state: 'minimumObserved', value: input.value }
          : input;
        const preview = previewField(field, current?.[field] ?? null, stat, resolution);
        fieldPreviews[field] = preview.result;
        if (preview.proposed !== undefined) proposed[field] = preview.proposed;
      }

      const played = fieldPreviews.minutes.soccerTag;
      return {
        playerId: player.playerId,
        resolution,
        ...(played.state === 'omitted' ? {} : { playedMs: 'value' in played ? played.value : null }),
        ...(resolution === 'matched' && mapping
          ? { gesdepPlayer: { idjug: mapping.idjug, editorPlayerId: mapping.editorPlayerId } }
          : { candidates: [...new Set(candidates.map(row => row.editorPlayerId))].map(editorPlayerId => ({ editorPlayerId })) }),
        fields: fieldPreviews,
        proposed
      };
    });

    return { source, target: { teamId, matchId, season }, players };
  }
}
