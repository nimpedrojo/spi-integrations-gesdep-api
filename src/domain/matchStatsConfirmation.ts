import type { CurrentMatchStats, LiveMatchPlayer, MatchStatField, MatchStatsPreviewRequest, ProposedMatchStats } from './matchStatsPreview.js';

export interface MatchStatsTarget {
  teamId: string;
  matchId: string;
  season: string;
}

export interface MatchStatsSnapshot {
  source: MatchStatsPreviewRequest['source'];
  target: MatchStatsTarget;
  players: Array<{
    playerId: string;
    gesdepPlayer: { idjug: string; editorPlayerId: string };
    current: CurrentMatchStats;
    proposed: ProposedMatchStats;
  }>;
}

export interface EditableMatchPlayer extends LiveMatchPlayer {
  rowHandler: string;
}

export interface ConfirmationField {
  playerId: string;
  field: MatchStatField;
  previous: CurrentMatchStats[MatchStatField];
  proposed: number;
  status: 'pending' | 'pendingVerification' | 'verified' | 'conflict';
  observed?: CurrentMatchStats[MatchStatField];
}

export interface ConfirmationConflict {
  playerId?: string;
  field?: MatchStatField;
  reason: 'playerUnavailable' | 'valueChanged' | 'matchUnavailable' | 'playerChangedBeforeSave';
  expected?: CurrentMatchStats[MatchStatField];
  observed?: CurrentMatchStats[MatchStatField];
}

export interface ConfirmationProgress {
  fields: ConfirmationField[];
  conflicts: ConfirmationConflict[];
  terminal?: 'verified' | 'conflict';
}

export interface MatchStatsConfirmationRecord {
  snapshot: MatchStatsSnapshot;
  progress: ConfirmationProgress | null;
}
