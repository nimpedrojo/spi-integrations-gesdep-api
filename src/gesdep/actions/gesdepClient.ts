import { Browser, BrowserContext, Dialog, Locator, Page } from 'playwright';
import { createBrowser } from '../browser/browserFactory.js';
import { selectors } from '../selectors/index.js';
import { AppError, ExternalServiceError, MatchPreviewError, ParsingError } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { safeStatValue, summarizeMatchStatsError, type MatchStatsSaveTrace } from '../../shared/matchStatsDiagnostics.js';
import { config } from '../../shared/config.js';
import type { LiveMatchStatsSession } from '../../application/confirmMatchStats.js';
import { matchStatFields, type ProposedMatchStats } from '../../domain/matchStatsPreview.js';
import type { EditableMatchPlayer, MatchStatsTarget } from '../../domain/matchStatsConfirmation.js';
import { alignmentTableRows, assertMatchScope, parseCurrentMatchStat, readMatchAlignment, resolveLiveMatchUrl } from '../parsers/matchAlignmentParser.js';
import { TeamsParser } from '../parsers/teamsParser.js';

export interface LoginCredentials {
  username: string;
  password: string;
}

type MatchAlignment = ReturnType<typeof readMatchAlignment>;
type AlignmentRow = MatchAlignment['rows'][number];
interface OpenMatchAlignment {
  page: Page;
  detailUrl: URL;
  openAlignment(): Promise<MatchAlignment>;
  openPlayer(alignment: MatchAlignment, row: AlignmentRow): Promise<{ editor: Locator; player: EditableMatchPlayer }>;
}

export const buildPlayerDetailUrl = (playerId: string): URL => {
  const detailUrl = new URL(selectors.players.path, config.GESDEP_BASE_URL);
  // Gesdep links to player detail pages with `idjug`; using a different param can
  // resolve to the wrong page while still returning valid HTML.
  detailUrl.searchParams.set('idjug', playerId);
  return detailUrl;
};

export const buildTeamWorkStatsUrl = (): URL => new URL(selectors.workStats.path, config.GESDEP_BASE_URL);
export const buildTeamMatchStatsUrl = (): URL => new URL(selectors.matchStats.path, config.GESDEP_BASE_URL);

const normalizeComparableText = (value: string | null | undefined) =>
  value
    ?.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase() ?? '';

const validationCategory = (message: string) => {
  const text = normalizeComparableText(message);
  if (/obligatori|requerid|required/.test(text)) return 'required';
  if (/rango|limite|minimo|maximo|range/.test(text)) return 'range';
  if (/invalid|formato|format|numerico/.test(text)) return 'invalidValue';
  return 'unclassified';
};

export class GesdepClient {
  private browser?: Browser;
  private browserContext?: BrowserContext;

  async init() {
    if (!this.browser) {
      this.browser = await createBrowser();
    }

    if (!this.browserContext) {
      this.browserContext = await this.browser.newContext();
      logger.info('Browser context initialized for Gesdep');
    }
  }

  private async openAuthenticatedPage(): Promise<Page> {
    return this.login({
      username: config.GESDEP_USERNAME,
      password: config.GESDEP_PASSWORD
    });
  }

  async login(credentials: LoginCredentials): Promise<Page> {
    await this.init();

    return this.loginInContext(this.browserContext!, credentials);
  }

  private async loginInContext(context: BrowserContext, credentials: LoginCredentials): Promise<Page> {
    const page = await context.newPage();
    try {
      await page.goto(new URL(selectors.login.path, config.GESDEP_BASE_URL).toString(), {
        waitUntil: 'domcontentloaded'
      });
      await page.fill(selectors.login.username, credentials.username);
      await page.fill(selectors.login.password, credentials.password);
      await page.click(selectors.login.submit);
      await page.waitForSelector(selectors.login.success, {
        state: 'attached'
      });
      return page;
    } catch (err) {
      await page.close();
      logger.error({ stage: 'login', error: summarizeMatchStatsError(err) }, 'Gesdep login failed');
      throw new ExternalServiceError('Failed to login to Gesdep');
    }
  }

  private async resolvePlayerDetailUrl(page: Page, playerId: string): Promise<string> {
    return buildPlayerDetailUrl(playerId).toString();
  }

  private async resolveStatsTeamOptionValue(page: Page, teamId: string, teamName?: string) {
    const optionValues = await page.locator(`${selectors.workStats.team} option`).evaluateAll((options) =>
      options.map((option) => ({
        value: option.getAttribute('value') ?? '',
        text: option.textContent?.trim() ?? ''
      }))
    );

    if (optionValues.some((option) => option.value === teamId)) {
      return teamId;
    }

    if (teamName) {
      const normalizedTarget = normalizeComparableText(teamName);
      const byName = optionValues.find((option) => normalizeComparableText(option.text) === normalizedTarget);
      if (byName) {
        return byName.value;
      }
    }

    throw new ExternalServiceError('Team is not available in Gesdep work stats selector', {
      teamId,
      teamName
    });
  }

  private async resolveSelectOptionValue(page: Page, selector: string, targetValue: string, targetText?: string, requireUnique = false) {
    const optionValues = await page.locator(`${selector} option`).evaluateAll((options) =>
      options.map((option) => ({
        value: option.getAttribute('value') ?? '',
        text: option.textContent?.trim() ?? ''
      }))
    );

    const byId = optionValues.filter(option => option.value === targetValue);
    const candidates = byId.length > 0 || !targetText ? byId : optionValues.filter(
      option => normalizeComparableText(option.text) === normalizeComparableText(targetText)
    );
    if (requireUnique && candidates.length > 1) {
      throw new MatchPreviewError('AMBIGUOUS_TEAM', 'Más de una opción del listado corresponde al equipo', 409);
    }
    if (candidates.length > 0) {
      return candidates[0].value;
    }
    if (requireUnique) {
      throw new MatchPreviewError('TEAM_NOT_FOUND', 'No se encontró el equipo en el selector de partidos de Gesdep', 404);
    }

    throw new ExternalServiceError('Option is not available in Gesdep selector', {
      selector,
      targetValue,
      targetText
    });
  }

  async fetchHtml(url: string): Promise<string> {
    await this.init();
    const page = await this.browserContext!.newPage();
    try {
      await page.goto(url);
      return page.content();
    } catch (err) {
      logger.error({ err, url }, 'Fetching page failed');
      throw new ExternalServiceError('Failed to fetch Gesdep page');
    }
  }

  async openTeamsPage(): Promise<Page> {
    const page = await this.openAuthenticatedPage();

    try {
      await page.goto(new URL(selectors.teams.path, config.GESDEP_BASE_URL).toString(), {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector(selectors.teams.ready, {
        state: 'attached'
      });
      return page;
    } catch (err) {
      await page.close();
      logger.error({ stage: 'openTeams', error: summarizeMatchStatsError(err) }, 'Opening teams page failed');
      throw new ExternalServiceError('Failed to open Gesdep teams page');
    }
  }

  async fetchTeamsHtml(): Promise<string> {
    const page = await this.openTeamsPage();

    try {
      return await page.content();
    } catch (err) {
      logger.error({ stage: 'readTeams', error: summarizeMatchStatsError(err) }, 'Reading teams page HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep teams HTML');
    } finally {
      await page.close();
    }
  }

  async fetchTeamHtml(teamId: string): Promise<string> {
    const page = await this.openAuthenticatedPage();

    try {
      await page.goto(new URL(`${selectors.teams.path}?idequ=${encodeURIComponent(teamId)}`, config.GESDEP_BASE_URL).toString(), {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector(selectors.teams.detailPlayers, {
        state: 'attached'
      });
      return await page.content();
    } catch (err) {
      logger.error({ err, teamId }, 'Reading team detail HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep team detail HTML');
    } finally {
      await page.close();
    }
  }

  async fetchPlayerHtml(playerId: string): Promise<string> {
    const page = await this.openAuthenticatedPage();

    try {
      await page.goto(await this.resolvePlayerDetailUrl(page, playerId), {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector(selectors.players.card, {
        state: 'attached'
      });
      return await page.content();
    } catch (err) {
      logger.error({ err, playerId }, 'Reading player detail HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep player detail HTML');
    } finally {
      await page.close();
    }
  }

  async fetchPlayerHtmlBatch(playerIds: string[]): Promise<Record<string, string>> {
    if (playerIds.length === 0) {
      return {};
    }

    await this.init();
    const results: Record<string, string> = {};
    const pendingPlayerIds = [...playerIds];

    const worker = async () => {
      const context = await this.browser!.newContext();
      const page = await this.loginInContext(context, {
        username: config.GESDEP_USERNAME,
        password: config.GESDEP_PASSWORD
      });

      try {
        while (pendingPlayerIds.length > 0) {
          const playerId = pendingPlayerIds.shift();

          if (!playerId) {
            return;
          }

          await page.goto(await this.resolvePlayerDetailUrl(page, playerId), {
            waitUntil: 'domcontentloaded'
          });
          await page.waitForSelector(selectors.players.card, {
            state: 'attached'
          });
          results[playerId] = await page.content();
        }
      } catch (err) {
        logger.error({ err }, 'Reading player detail HTML failed in batch mode');
        throw new ExternalServiceError('Failed to read Gesdep player detail HTML');
      } finally {
        await page.close();
        await context.close();
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(config.GESDEP_DETAIL_CONCURRENCY, playerIds.length) }, async () => worker())
    );

    return results;
  }

  async fetchTeamWorkStatsHtml(teamId: string, from: string, to: string, teamName?: string): Promise<string> {
    const page = await this.openAuthenticatedPage();

    try {
      await page.goto(buildTeamWorkStatsUrl().toString(), {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector(selectors.workStats.ready, {
        state: 'attached'
      });
      const statsTeamValue = await this.resolveStatsTeamOptionValue(page, teamId, teamName);
      await page.selectOption(selectors.workStats.team, statsTeamValue);
      await page.fill(selectors.workStats.from, from);
      await page.fill(selectors.workStats.to, to);

      await Promise.allSettled([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }),
        page.click(selectors.workStats.search)
      ]);

      await page.waitForSelector(selectors.workStats.chart, {
        state: 'attached'
      });
      await page.waitForSelector(selectors.workStats.top20, {
        state: 'attached'
      });
      return await page.content();
    } catch (err) {
      logger.error({ err, teamId, teamName, from, to }, 'Reading team work stats HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep team work stats HTML');
    } finally {
      await page.close();
    }
  }

  private async openTeamMatchStatsPage(
    teamId: string,
    competition: 'all' | 'league' | 'cup' | 'friendly' | 'tournament',
    result: 'all' | 'won' | 'drawn' | 'lost',
    teamName?: string,
    requireUniqueTeam = false
  ): Promise<{ page: Page; selectedTeamId: string }> {
    const page = await this.openAuthenticatedPage();

    try {
      await page.goto(buildTeamMatchStatsUrl().toString(), {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForSelector(selectors.matchStats.ready, {
        state: 'attached'
      });

      const setFilter = (selector: string, value?: string) => {
        if (requireUniqueTeam) return this.selectLiveMatchFilter(page, selector, value);
        return value === undefined ? page.check(selector) : page.selectOption(selector, value);
      };
      const selectedTeamId = await this.resolveSelectOptionValue(page, selectors.matchStats.team, teamId, teamName, requireUniqueTeam);
      await setFilter(selectors.matchStats.team, selectedTeamId);

      const competitionValue =
        competition === 'league' ? '1'
          : competition === 'cup' ? '2'
            : competition === 'friendly' ? '3'
              : competition === 'tournament' ? '4'
                : '0';
      await setFilter(selectors.matchStats.competition, competitionValue);

      const resultSelector =
        result === 'won' ? selectors.matchStats.resultWon
          : result === 'drawn' ? selectors.matchStats.resultDrawn
            : result === 'lost' ? selectors.matchStats.resultLost
              : selectors.matchStats.resultAll;
      await setFilter(resultSelector);
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      await page.waitForSelector(selectors.matchStats.summary, { state: 'attached' });
      await page.waitForSelector(selectors.matchStats.list, { state: 'attached' });

      return { page, selectedTeamId };
    } catch (err) {
      await page.close();
      if (err instanceof MatchPreviewError) throw err;
      logger.error({ stage: 'openMatchList', error: summarizeMatchStatsError(err) }, 'Reading team match stats HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep team match stats HTML');
    }
  }

  private async selectLiveMatchFilter(page: Page, selector: string, value?: string) {
    const field = page.locator(selector);
    if (value === undefined ? await field.isChecked() : await field.inputValue() === value) return;

    const change = () => value === undefined ? page.check(selector) : page.selectOption(selector, value);
    const handler = await field.getAttribute(value === undefined ? 'onclick' : 'onchange');
    if (handler?.includes('__doPostBack')) {
      const listUrl = new URL(page.url());
      const [response] = await Promise.all([
        page.waitForResponse(candidate => {
          const url = new URL(candidate.url());
          return candidate.request().method() === 'POST' && url.origin === listUrl.origin &&
            url.pathname.toLowerCase() === listUrl.pathname.toLowerCase();
        }, { timeout: 10000 }),
        change()
      ]);
      await response.finished();
    } else {
      await change();
    }
    await page.waitForLoadState('networkidle', { timeout: 10000 });
  }

  async fetchTeamMatchStatsHtml(
    teamId: string,
    competition: 'all' | 'league' | 'cup' | 'friendly' | 'tournament',
    result: 'all' | 'won' | 'drawn' | 'lost',
    teamName?: string
  ): Promise<string> {
    const { page } = await this.openTeamMatchStatsPage(teamId, competition, result, teamName);
    try {
      return await page.content();
    } catch (err) {
      logger.error({ err, teamId, teamName, competition, result }, 'Reading team match stats HTML failed');
      throw new ExternalServiceError('Failed to read Gesdep team match stats HTML');
    } finally {
      await page.close();
    }
  }

  private async openLiveMatch(target: MatchStatsTarget): Promise<OpenMatchAlignment> {
    const { teamId, matchId, season } = target;
    const teams = new TeamsParser().parse(await this.fetchTeamsHtml());
    const team = teams.find(item => item.id === teamId);
    if (team && teams.filter(item => normalizeComparableText(item.name) === normalizeComparableText(team.name)).length > 1) {
      throw new MatchPreviewError('AMBIGUOUS_TEAM', 'El nombre del equipo no es único en el listado de Gesdep', 409);
    }
    const { page, selectedTeamId } = await this.openTeamMatchStatsPage(teamId, 'all', 'all', team?.name, true);
    const { matchDetail } = selectors;

    try {
      const listing = await page.content();
      assertMatchScope(listing, selectedTeamId, season);
      const detailUrl = resolveLiveMatchUrl(listing, page.url(), matchId);
      const assertDetailUrl = () => {
        const currentUrl = new URL(page.url());
        if (currentUrl.origin !== detailUrl.origin ||
            currentUrl.pathname.toLowerCase() !== detailUrl.pathname.toLowerCase() ||
            currentUrl.searchParams.getAll('idp').length !== 1 || currentUrl.searchParams.get('idp') !== matchId) {
          throw new ParsingError('La ficha abierta no corresponde al partido solicitado');
        }
      };
      const openAlignment = async () => {
        await page.goto(detailUrl.toString(), { waitUntil: 'domcontentloaded' });
        assertDetailUrl();
        await page.waitForSelector(`${matchDetail.alignment}, ${matchDetail.alignmentPanel}`, { state: 'attached', timeout: 10000 });
        const html = await page.content();
        assertMatchScope(html, selectedTeamId, season);
        return readMatchAlignment(html);
      };

      const openPlayer = async (alignment: MatchAlignment, row: AlignmentRow) => {
        const rowSelector = `tr[onclick="${row.handler}"]`;
        const playerRow = alignment.tableIndex === undefined
          ? page.locator(`${alignment.containerSelector} ${rowSelector}`)
          : page.locator(alignment.containerSelector).nth(alignment.tableIndex).locator(alignmentTableRows(rowSelector));
        await playerRow.click({ timeout: 10000 });
        const editor = page.locator(matchDetail.editor);
        await editor.waitFor({ state: 'visible', timeout: 10000 });
        assertDetailUrl();
        assertMatchScope(await page.content(), selectedTeamId, season);
        const editorPlayerId = await editor.locator(matchDetail.player).inputValue({ timeout: 10000 });
        if (!/^\d+$/.test(editorPlayerId)) {
          throw new ParsingError('No se pudo identificar al jugador seleccionado en el editor de la alineación');
        }

        const [minutes, goals, yellowCards, redCards] = await Promise.all([
          matchDetail.minutes, matchDetail.goals, matchDetail.yellowCards, matchDetail.redCards
        ].map(selector => editor.locator(selector).inputValue({ timeout: 10000 }).then(parseCurrentMatchStat)));
        return { editor, player: { editorPlayerId, rowHandler: row.handler, name: row.name, shirtNumber: row.shirtNumber,
          current: { minutes, goals, yellowCards, redCards } } };
      };
      return { page, detailUrl, openAlignment, openPlayer };
    } catch (error) {
      await this.closeLiveMatchPage(page);
      throw error;
    }
  }

  private async closeLiveMatchPage(page: Page) {
    try {
      await page.close();
    } catch (error) {
      logger.warn({ stage: 'closeMatch', error: summarizeMatchStatsError(error) }, 'Gesdep match page close failed');
    }
  }

  async withLiveMatch<T>(target: MatchStatsTarget, operation: (match: LiveMatchStatsSession) => Promise<T>): Promise<T> {
    const match = await this.openLiveMatch(target);
    try {
      return await operation({
        readAlignment: () => this.readOpenMatchAlignment(match),
        readPlayerStats: async player => (await this.openExpectedPlayer(match, player)).player.current,
        savePlayerStats: (player, proposed, trace) => this.saveMatchPlayerStats(match, player, proposed, trace)
      });
    } finally {
      await this.closeLiveMatchPage(match.page);
    }
  }

  async readLiveMatchAlignment(teamId: string, matchId: string, season: string): Promise<EditableMatchPlayer[]> {
    try {
      return await this.withLiveMatch({ teamId, matchId, season }, match => match.readAlignment());
    } catch (error) {
      if (error instanceof AppError) throw error;
      logger.warn({ stage: 'liveAlignment', error: summarizeMatchStatsError(error) }, 'Gesdep live alignment failed');
      throw new ExternalServiceError('No se pudo leer la alineación en vivo de Gesdep');
    }
  }

  private async readOpenMatchAlignment({ openAlignment, openPlayer }: OpenMatchAlignment): Promise<EditableMatchPlayer[]> {
    let alignment = await openAlignment();
    const { rows } = alignment;
    const players: EditableMatchPlayer[] = [];
    for (const [index, row] of rows.entries()) {
      if (index > 0) {
        // Return to the original read page without submitting or reloading a postback.
        alignment = await openAlignment();
        const currentRows = alignment.rows;
        if (currentRows.length !== rows.length || currentRows.some((current, position) =>
          current.handler !== rows[position].handler || current.name !== rows[position].name ||
          current.shirtNumber !== rows[position].shirtNumber)) {
          throw new ParsingError('La alineación cambió mientras se preparaba la vista previa');
        }
      }
      const { player } = await openPlayer(alignment, row);
      players.push(player);
    }
    return players;
  }

  private async openExpectedPlayer({ openAlignment, openPlayer }: OpenMatchAlignment, expected: EditableMatchPlayer) {
    const alignment = await openAlignment();
    const row = alignment.rows.find(row => row.handler === expected.rowHandler);
    if (!row) throw new MatchPreviewError('ALIGNMENT_CHANGED', 'La fila validada ya no está en la alineación', 409);
    const opened = await openPlayer(alignment, row);
    if (opened.player.editorPlayerId !== expected.editorPlayerId) {
      throw new MatchPreviewError('ALIGNMENT_CHANGED', 'El editor corresponde a otro jugador de la alineación', 409);
    }
    return opened;
  }

  private async saveMatchPlayerStats(match: OpenMatchAlignment, player: EditableMatchPlayer, proposed: ProposedMatchStats,
    trace?: MatchStatsSaveTrace): Promise<void> {
    const fields = matchStatFields.filter(field => proposed[field] !== undefined);
    if (fields.length === 0) return;
    let started = Date.now();
    const details = () => ({ ...trace, elapsedMs: Date.now() - started });
    const logStage = (stage: string, extra: Record<string, unknown> = {}) =>
      logger.info({ ...details(), stage, ...extra }, 'Gesdep match save');
    const logFailure = (stage: string, error: unknown, extra: Record<string, unknown> = {}) =>
      logger.warn({ ...details(), stage, ...extra, error: summarizeMatchStatsError(error) }, 'Gesdep match save failed');

    let stage = 'openEditor';
    let fieldInProgress: typeof fields[number] | undefined;
    let otherPathPostResponses = 0;
    const { matchDetail } = selectors;
    const saveButton: { matches?: number; enabled?: boolean } = {};
    try {
      const { page, detailUrl } = match;
      const { editor, player: { current } } = await this.openExpectedPlayer(match, player);
      logStage(stage);
      started = Date.now();
      stage = 'checkCurrent';
      if (matchStatFields.some(field => current[field] !== player.current[field])) {
        throw new MatchPreviewError('ALIGNMENT_CHANGED', 'Los valores del jugador cambiaron antes de guardar', 409);
      }

      for (const field of fields) {
        fieldInProgress = field;
        const control = editor.locator(matchDetail[field]);
        stage = 'fillControl';
        await control.fill(String(proposed[field]), { timeout: 10000 });
        stage = 'controlRead';
        const observed = parseCurrentMatchStat(await control.inputValue({ timeout: 10000 }));
        const matchesProposal = observed === proposed[field];
        logStage(stage, { field, selector: matchDetail[field], previous: safeStatValue(current[field]), requested: proposed[field],
          observed: safeStatValue(observed), matchesProposal });
        if (!matchesProposal) throw new ExternalServiceError('El control no contiene el valor propuesto');
      }
      fieldInProgress = undefined;

      stage = 'saveButton';
      const save = editor.locator(matchDetail.saveAndExit);
      saveButton.matches = await save.count();
      if (saveButton.matches !== 1) {
        throw new ExternalServiceError('Se esperaba un único control Guardar y salir en el editor de alineación');
      }
      await save.waitFor({ state: 'visible', timeout: 10000 });
      saveButton.enabled = await save.isEnabled({ timeout: 10000 });
      if (!saveButton.enabled) throw new ExternalServiceError('El control Guardar y salir está deshabilitado');
      logStage(stage, { editor: matchDetail.editor, selector: matchDetail.saveAndExit, located: true, ...saveButton });

      const onDialog = (dialog: Dialog) => {
        logStage('saveValidationDialog', { type: dialog.type(), category: validationCategory(dialog.message()) });
        // Preserve Playwright's default dismissal when there is no listener.
        void dialog.dismiss().catch(error => logFailure('dismissSaveDialog', error));
      };
      page.on('dialog', onDialog);
      try {
        const waiting = page.waitForResponse(candidate => {
          const url = new URL(candidate.url());
          if (candidate.request().method() !== 'POST' || url.origin !== detailUrl.origin) return false;
          if (url.pathname.toLowerCase() === detailUrl.pathname.toLowerCase()) return true;
          otherPathPostResponses++;
          return false;
        }, { timeout: 10000 }).then(response => ({ response }), error => ({ error }));

        stage = 'saveClick';
        await save.click({ timeout: 10000 });
        logStage(stage);

        stage = 'saveResponse';
        const outcome = await waiting;
        if ('error' in outcome) throw outcome.error;
        const { response } = outcome;
        logStage(stage, { httpStatus: response.status(), ok: response.ok(), otherPathPostResponses });
        stage = 'finishSaveResponse';
        const failure = await response.finished();
        if (failure) throw failure;
        if (!response.ok()) throw new ExternalServiceError('Gesdep devolvió un error al guardar');
        logStage(stage);
      } finally {
        page.off('dialog', onDialog);
        try {
          const [text, invalidControls] = await Promise.all([
            page.locator(matchDetail.validationMessage).allTextContents(),
            editor.locator(':is(input, select, textarea):invalid:visible').count()
          ]);
          const messages = text.filter(message => message.trim());
          logStage('saveValidation', { visibleMessages: messages.length, invalidControls,
            categories: [...new Set(messages.map(validationCategory))] });
        } catch (error) {
          logFailure('saveValidation', error);
        }
      }
      logStage('save');
    } catch (error) {
      logFailure(stage, error, { field: fieldInProgress, otherPathPostResponses,
        ...(stage === 'saveButton' ? { editor: matchDetail.editor, selector: matchDetail.saveAndExit, ...saveButton } : {}) });
      throw error;
    }
  }

  async fetchPlayerHtmlBatchByPaths(playerPathsById: Record<string, string>): Promise<Record<string, string>> {
    const entries = Object.entries(playerPathsById).filter(([, path]) => path);
    if (entries.length === 0) {
      return {};
    }

    await this.init();
    const results: Record<string, string> = {};
    const pendingEntries = [...entries];

    const worker = async () => {
      const context = await this.browser!.newContext();
      const page = await this.loginInContext(context, {
        username: config.GESDEP_USERNAME,
        password: config.GESDEP_PASSWORD
      });

      try {
        while (pendingEntries.length > 0) {
          const entry = pendingEntries.shift();
          if (!entry) {
            return;
          }

          const [playerId, playerPath] = entry;
          await page.goto(new URL(playerPath, config.GESDEP_BASE_URL).toString(), {
            waitUntil: 'domcontentloaded'
          });
          await page.waitForSelector(selectors.players.card, {
            state: 'attached'
          });
          results[playerId] = await page.content();
        }
      } catch (err) {
        logger.error({ err }, 'Reading player detail HTML failed in batch mode using team references');
        throw new ExternalServiceError('Failed to read Gesdep player detail HTML');
      } finally {
        await page.close();
        await context.close();
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(config.GESDEP_DETAIL_CONCURRENCY, entries.length) }, async () => worker())
    );

    return results;
  }

  async fetchTeamHtmlBatch(teamIds: string[]): Promise<Record<string, string>> {
    if (teamIds.length === 0) {
      return {};
    }

    const authPage = await this.openAuthenticatedPage();
    const results: Record<string, string> = {};
    const pendingTeamIds = [...teamIds];

    const worker = async () => {
      while (pendingTeamIds.length > 0) {
        const teamId = pendingTeamIds.shift();

        if (!teamId) {
          return;
        }

        const page = await this.browserContext!.newPage();

        try {
          await page.goto(new URL(`${selectors.teams.path}?idequ=${encodeURIComponent(teamId)}`, config.GESDEP_BASE_URL).toString(), {
            waitUntil: 'domcontentloaded'
          });
          await page.waitForSelector(selectors.teams.detailPlayers, {
            state: 'attached'
          });
          results[teamId] = await page.content();
        } catch (err) {
          logger.error({ err, teamId }, 'Reading team detail HTML failed in batch mode');
          throw new ExternalServiceError('Failed to read Gesdep team detail HTML');
        } finally {
          await page.close();
        }
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(config.GESDEP_DETAIL_CONCURRENCY, teamIds.length) }, async () => worker())
      );
      return results;
    } finally {
      await authPage.close();
    }
  }
}
