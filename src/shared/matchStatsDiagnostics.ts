import { AppError, MatchPreviewError } from './errors.js';

export interface MatchStatsSaveTrace {
  previewId: string;
  attemptId: string;
  playerIndex: number;
}

export const safeStatValue = (value: string | number | null) => typeof value === 'string' ? 'unrecognized' : value;

export const summarizeMatchStatsError = (error: unknown) => {
  if (error instanceof MatchPreviewError) return { kind: 'matchCheck', statusCode: error.statusCode };
  if (error instanceof AppError) return { kind: 'applicationError', statusCode: error.statusCode };
  if (!(error instanceof Error)) return { kind: 'unknownError' };
  // Playwright error messages can include input values, URLs and DOM fragments.
  if (error.message.includes('strict mode violation')) return { kind: 'ambiguousLocator' };
  if (error.name === 'TimeoutError') return { kind: 'timeout' };
  if (/Target page, context or browser has been closed/i.test(error.message)) return { kind: 'pageClosed' };
  if (/net::ERR_[A-Z_]+/.test(error.message)) return { kind: 'navigationError' };
  return { kind: 'unexpectedError' };
};
