import { load } from 'cheerio';
import { MatchPreviewError, ParsingError } from '../../shared/errors.js';
import { selectors } from '../selectors/index.js';
import { extractSeason } from './teamsParser.js';

const cleanText = (value: string) => value.replace(/\s+/g, ' ').trim();

export const assertMatchScope = (html: string, teamId: string, season: string) => {
  const $ = load(html);
  const selectedTeam = $(selectors.matchStats.team).val();
  const activeSeason = extractSeason(cleanText($(selectors.teams.season).text()));
  if (typeof selectedTeam !== 'string' || !selectedTeam || !activeSeason) {
    throw new ParsingError('No se pudo verificar el equipo y la temporada en Gesdep');
  }
  if (selectedTeam !== teamId || activeSeason !== season) {
    throw new MatchPreviewError('MATCH_SCOPE_MISMATCH', 'El equipo o la temporada de Gesdep no coincide', 409);
  }
};

export const resolveLiveMatchUrl = (html: string, listUrl: string, matchId: string): URL => {
  const $ = load(html);
  const origin = new URL(listUrl).origin;
  const handlers = $(`${selectors.matchStats.list} tr[onclick]`).toArray();
  const matches = handlers.flatMap(row => {
    const handler = $(row).attr('onclick') ?? '';
    const path = handler.match(/^\s*document\.location\s*=\s*(["'])(.*?)\1\s*;?\s*$/i)?.[2];
    if (!path) return [];

    const url = new URL(path, listUrl);
    if (url.origin !== origin || url.username || url.password ||
      url.pathname.toLowerCase() !== selectors.matchDetail.path.toLowerCase() ||
      !url.searchParams.getAll('idp').includes(matchId)) return [];

    if (url.searchParams.getAll('idp').length !== 1) {
      throw new MatchPreviewError('AMBIGUOUS_MATCH', 'La fila tiene más de un identificador idp', 409);
    }
    return [url];
  });

  if (matches.length > 1) {
    throw new MatchPreviewError('AMBIGUOUS_MATCH', 'Más de una fila del listado identifica el partido', 409);
  }
  if (matches.length === 0) {
    throw new MatchPreviewError('MATCH_NOT_FOUND', 'No se encontró el idp en el listado en vivo del equipo', 404);
  }
  return matches[0];
};

const playerRowHandler = /^\s*btnSubmitAli_Click\(\s*\d+\s*\)\s*;?\s*$/;

export const alignmentTableRows = (rowSelector: string) =>
  `:scope > :is(thead, tbody, tfoot) > ${rowSelector}, :scope > ${rowSelector}`;

export const readMatchAlignment = (html: string) => {
  const $ = load(html);
  const { alignment, alignmentPanel } = selectors.matchDetail;
  const legacy = $(alignment);
  if (legacy.length > 1) {
    throw new ParsingError('No se pudo identificar la alineación del partido');
  }

  let containerSelector = alignment;
  let tableIndex: number | undefined;
  let rows = legacy.find('tr[onclick]');
  if (rows.length === 0) {
    const panel = $(alignmentPanel);
    if (panel.length > 1 || (panel.length === 0 && legacy.length === 0)) {
      throw new ParsingError('No se pudo identificar la alineación del partido');
    }

    const tableSelector = `${alignmentPanel} table`;
    const candidates = $(tableSelector).toArray().flatMap((table, index) => {
      const playerRows = $(table).find(alignmentTableRows('tr[onclick]')).filter((_, row) =>
        playerRowHandler.test($(row).attr('onclick') ?? '')
      );
      return playerRows.length > 0 ? [{ index, rows: playerRows }] : [];
    });
    if (candidates.length > 1) {
      throw new MatchPreviewError('AMBIGUOUS_ALIGNMENT', 'Hay más de una tabla con filas de jugadores en la alineación de Gesdep', 409);
    }
    if (candidates.length === 1) {
      containerSelector = tableSelector;
      tableIndex = candidates[0].index;
      rows = candidates[0].rows;
    }
  }

  const handlers = new Set<string>();
  const players = rows.toArray().map(row => {
    const handler = $(row).attr('onclick') ?? '';
    if (!playerRowHandler.test(handler) || handlers.has(handler)) {
      throw new ParsingError('No se pudo identificar de forma inequívoca una fila de la alineación');
    }
    handlers.add(handler);
    const cells = $(row).children('td');
    return { handler, shirtNumber: cleanText(cells.eq(0).text()), name: cleanText(cells.eq(1).text()) };
  });
  return { containerSelector, tableIndex, rows: players };
};

export const readAlignmentRows = (html: string) => readMatchAlignment(html).rows;

export const parseCurrentMatchStat = (raw: string): string | number | null => {
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  return raw;
};
