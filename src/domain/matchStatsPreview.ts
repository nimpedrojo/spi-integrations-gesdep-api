import { z } from 'zod';

const identifier = z.string().trim().min(1);
const count = z.number().int().nonnegative().safe();
const stat = z.discriminatedUnion('state', [
  z.object({ state: z.literal('confirmed'), value: count }).strict(),
  z.object({ state: z.literal('minimumObserved'), value: count }).strict(),
  z.object({ state: z.literal('unknown') }).strict(),
  z.object({ state: z.literal('omitted') }).strict()
]);

export const matchStatsPreviewRequestSchema = z.object({
  source: z.object({
    matchId: identifier,
    revision: count,
    unattributed: z.object({
      goals: count.optional(),
      yellowCards: count.optional(),
      redCards: count.optional()
    }).strict().optional()
  }).strict(),
  season: identifier,
  players: z.array(z.object({
    playerId: identifier,
    confirmedMapping: z.object({
      teamId: identifier,
      season: identifier,
      idjug: identifier,
      editorPlayerId: z.string().regex(/^\d+$/)
    }).strict().optional(),
    hint: z.object({ name: identifier.optional(), shirtNumber: identifier.optional() }).strict().optional(),
    stats: z.object({
      playedMs: stat.optional(),
      goals: stat.optional(),
      yellowCards: stat.optional(),
      redCards: stat.optional()
    }).strict()
  }).strict()).min(1)
}).strict();

export type MatchStatsPreviewRequest = z.infer<typeof matchStatsPreviewRequestSchema>;
export type PreviewStat = z.infer<typeof stat>;
export type MatchStatField = 'minutes' | 'goals' | 'yellowCards' | 'redCards';
export const matchStatFields: readonly MatchStatField[] = ['minutes', 'goals', 'yellowCards', 'redCards'];
export type CurrentMatchStats = Record<MatchStatField, string | number | null>;
export type ProposedMatchStats = Partial<Record<MatchStatField, number>>;

export interface LiveMatchPlayer {
  editorPlayerId: string;
  name: string;
  shirtNumber: string;
  current: CurrentMatchStats;
}

export type PlayerResolution = 'matched' | 'confirmationRequired' | 'scopeMismatch' | 'ambiguous' | 'absent';

export interface PreviewField {
  current: CurrentMatchStats[MatchStatField];
  soccerTag: PreviewStat;
  eligible: boolean;
  reason?: Exclude<PlayerResolution, 'matched'> | 'minimumObserved' | 'unknown' | 'omitted' |
    'fractionalMinutes' | 'unsupportedValue' | 'unrecognizedCurrentValue';
}
