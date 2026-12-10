import { load } from 'cheerio';
import { errors, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmMatchStats } from '../src/application/confirmMatchStats.js';
import type { MatchStatsSnapshot } from '../src/domain/matchStatsConfirmation.js';
import { buildPlayerDetailUrl, GesdepClient } from '../src/gesdep/actions/gesdepClient.js';
import { selectors } from '../src/gesdep/selectors/index.js';
import { logger } from '../src/shared/logger.js';

afterEach(() => { vi.restoreAllMocks(); });

describe('GesdepClient player detail URL', () => {
  it('builds the player detail URL using idjug', () => {
    const url = buildPlayerDetailUrl('PLAYER-123');

    expect(url.pathname).toBe('/v3/forms/players/frmjugadores.aspx');
    expect(url.searchParams.get('idjug')).toBe('PLAYER-123');
    expect(url.searchParams.get('idj')).toBeNull();
  });
});

const alignmentSaveId = 'ctl00_ContentPlaceHolder1_btnAliGuarda';
const alignmentSaveControl = `<input type="submit" id="${alignmentSaveId}" value="Guardar y salir">`;

const mockAlignmentClient = (layout: 'legacy' | 'panel', { saveControl = alignmentSaveControl, outsideEditor = '' } = {}) => {
  const client = new GesdepClient();
  const season = '<span id="ctl00_lblTemporada">CLUB DEMO TEMPORADA 2026-27</span>';
  const directoryHtml = `${season}<span id="ctl00_ContentPlaceHolder1_lblListaEqui"><div>
    <a href="frmequipos.aspx?idequ=team-demo"><table><tr><td>Equipo Demo</td></tr></table></a>
  </div></span>`;
  const scope = `${season}<select id="ctl00_ContentPlaceHolder1_cmbEquipos"><option value="12" selected>Equipo Demo</option></select>`;
  const listHtml = `${scope}<span id="ctl00_ContentPlaceHolder1_lblLista"><table>
    <tr onclick='document.location = "frmpartidomtn.aspx?vb=context-demo&amp;idp=match-demo"'><td></td></tr>
  </table></span>`;
  const playerRows = `
    <tr onclick="btnSubmitAli_Click(101)"><td>07</td><td>Jugador de prueba A</td><td>25</td></tr>
    <tr onclick="btnSubmitAli_Click(102)"><td>10</td><td>Jugador de prueba B</td><td>25</td></tr>`;
  const alignment = layout === 'legacy'
    ? `<span id="ctl00_ContentPlaceHolder1_lblAlineacion"><table>${playerRows}</table></span>`
    : `<span id="ctl00_ContentPlaceHolder1_lblAlineacion"></span>
      <div id="ctl00_ContentPlaceHolder1_pnlManteni"><div class="cuerpopanel">
        <div class="table-responsive">
          <table class="table table-bordered table-condensed"><tr><td>
            <span onclick="btnSubmitAli_Click(101)">Control de prueba</span>
          </td></tr></table>
          <table class="table table-bordered table-condensed">${playerRows}</table>
        </div>
      </div></div>`;
  const detailHtml = `${scope}${alignment}<table>${playerRows}</table>
    <div id="modalAli">
      <input type="submit" id="ctl00_ContentPlaceHolder1_btnGuardar2" value="Guardar y salir">
      ${saveControl}
      <input type="submit" id="ctl00_ContentPlaceHolder1_btnGuardarNuevo" value="Guardar y salir">
    </div>${outsideEditor}`;
  const detail = load(detailHtml);
  const directoryPage = { goto: vi.fn(), waitForSelector: vi.fn(), content: async () => directoryHtml, close: vi.fn() };
  let activeUrl: URL;
  let editorPlayerId = '';
  const { matchDetail, matchStats } = selectors;
  const initialValues: Record<string, string> = {
    [matchDetail.minutes]: '25', [matchDetail.goals]: '0', [matchDetail.yellowCards]: '1', [matchDetail.redCards]: ''
  };
  const persistedValues = new Map(['51', '52'].map(id => [id, { ...initialValues }]));
  const steps: string[] = [];
  let draft: Record<string, string> = {};
  const fillField = vi.fn((selector: string, value: string) => { draft[selector] = value; });
  const saveAndExit = vi.fn((_id: string | undefined) => {
    Object.assign(persistedValues.get(editorPlayerId)!, draft);
    steps.push(`save:${editorPlayerId}`);
    activeUrl = new URL(matchStats.path, activeUrl);
  });
  const validationMessages = vi.fn().mockResolvedValue([]);
  const rowEditor = {
    waitFor: vi.fn(),
    locator: (selector: string) => {
      if (selector === ':is(input, select, textarea):invalid:visible') return { count: async () => 0 };
      const controls = detail('#modalAli').find(selector);
      return {
        inputValue: async () => selector === matchDetail.player ? editorPlayerId : draft[selector] ?? persistedValues.get(editorPlayerId)![selector],
        fill: async (value: string) => fillField(selector, value),
        count: async () => controls.length,
        waitFor: async () => {
          if (controls.length !== 1 || controls.is('[hidden]')) throw new errors.TimeoutError('Control not visible');
        },
        isEnabled: async () => !controls.is('[disabled]'),
        click: async () => saveAndExit(controls.attr('id'))
      };
    }
  };
  const clickRow = vi.fn(async (rows: ReturnType<typeof detail>) => {
    expect(rows).toHaveLength(1);
    expect(rows.is('tr')).toBe(true);
    const handler = rows.attr('onclick');
    if (handler === 'btnSubmitAli_Click(101)') editorPlayerId = '51';
    else if (handler === 'btnSubmitAli_Click(102)') editorPlayerId = '52';
    else throw new Error('Unexpected click');
    steps.push(`editor:${editorPlayerId}`);
  });
  const matchPage = {
    goto: vi.fn((url: string) => {
      activeUrl = new URL(url);
      draft = {};
      editorPlayerId = '';
      steps.push(activeUrl.pathname === matchStats.path ? 'listing' : 'detail');
    }),
    url: () => activeUrl.toString(),
    content: async () => activeUrl.pathname.endsWith('frmpartidos.aspx') ? listHtml : detailHtml,
    waitForSelector: vi.fn(), selectOption: vi.fn(), check: vi.fn(), waitForLoadState: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
    waitForResponse: vi.fn().mockResolvedValue({ finished: async () => null, ok: () => true, status: () => 200 }),
    on: vi.fn(), off: vi.fn(),
    locator: (selector: string) => {
      if (selector === `${matchStats.team} option`) return { evaluateAll: async () => [{ value: '12', text: 'Equipo Demo' }] };
      if (selector === matchStats.team) return { inputValue: async () => '11', getAttribute: async () => '__doPostBack' };
      if (selector === matchStats.competition) return { inputValue: async () => '0' };
      if (selector === matchStats.resultAll) return { isChecked: async () => true };
      if (selector === matchDetail.editor) return rowEditor;
      if (selector === matchDetail.validationMessage) return { allTextContents: validationMessages };
      const elements = detail(selector);
      return {
        click: () => clickRow(elements),
        nth: (index: number) => ({
          locator: (rowSelector: string) => ({ click: () => clickRow(elements.eq(index).find(rowSelector)) })
        })
      };
    }
  };
  vi.spyOn(client as unknown as { openAuthenticatedPage: () => Promise<Page> }, 'openAuthenticatedPage')
    .mockResolvedValueOnce(directoryPage as unknown as Page).mockResolvedValueOnce(matchPage as unknown as Page);
  return { client, clickRow, directoryPage, matchPage, saveAndExit, fillField, validationMessages, steps };
};

const target = { teamId: 'team-demo', matchId: 'match-demo', season: '2026-27' };
const player = {
  editorPlayerId: '51', rowHandler: 'btnSubmitAli_Click(101)', name: 'Jugador de prueba A', shirtNumber: '07',
  current: { minutes: 25, goals: 0, yellowCards: 1, redCards: null }
};
const saveMinutes = (client: GesdepClient, minutes: number) =>
  client.withLiveMatch(target, match => match.savePlayerStats(player, { minutes }));

describe('GesdepClient live match alignment', () => {
  it.each(['legacy', 'panel'] as const)('opens %s alignment rows without submitting their editors', async (layout) => {
    const { client, clickRow, directoryPage, matchPage, saveAndExit } = mockAlignmentClient(layout);
    const players = await client.readLiveMatchAlignment('team-demo', 'match-demo', '2026-27');
    expect(matchPage.selectOption).toHaveBeenCalledWith(selectors.matchStats.team, '12');
    expect(matchPage.waitForResponse).toHaveBeenCalledOnce();
    expect(clickRow).toHaveBeenCalledTimes(2);
    expect(players.map(player => player.editorPlayerId)).toEqual(['51', '52']);
    expect(players.map(({ shirtNumber, name }) => [shirtNumber, name])).toEqual([
      ['07', 'Jugador de prueba A'], ['10', 'Jugador de prueba B']
    ]);
    expect(players[0].current).toEqual({ minutes: 25, goals: 0, yellowCards: 1, redCards: null });
    const detailVisits = matchPage.goto.mock.calls.slice(1).map(([url]) => new URL(url).searchParams);
    expect(detailVisits).toHaveLength(2);
    expect(detailVisits.every(params => params.get('idp') === 'match-demo' && params.get('vb') === 'context-demo')).toBe(true);
    expect(directoryPage.close).toHaveBeenCalledOnce();
    expect(matchPage.close).toHaveBeenCalledOnce();
    expect(saveAndExit).not.toHaveBeenCalled();
  });

  it('fills only the confirmed field, clicks only btnAliGuarda and reloads the validated detail', async () => {
    const { client, matchPage, saveAndExit, fillField } = mockAlignmentClient('panel');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    await client.withLiveMatch(target, async match => {
      await match.savePlayerStats(player, { minutes: 30 });
      expect(await match.readPlayerStats(player)).toEqual({ ...player.current, minutes: 30 });
      expect(matchPage.goto.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        selectors.matchStats.path, selectors.matchDetail.path, selectors.matchDetail.path
      ]);
      await expect(match.savePlayerStats(player, { minutes: 31 })).rejects.toMatchObject({ code: 'ALIGNMENT_CHANGED' });
    });
    expect(fillField.mock.calls).toEqual([[selectors.matchDetail.minutes, '30']]);
    expect(saveAndExit.mock.calls).toEqual([[alignmentSaveId]]);
    expect(info.mock.calls.map(([details]) => details)).toEqual([
      expect.objectContaining({ stage: 'openEditor', elapsedMs: expect.any(Number) }),
      expect.objectContaining({ stage: 'controlRead', field: 'minutes', requested: 30, observed: 30, matchesProposal: true }),
      expect.objectContaining({ stage: 'saveButton', editor: '#modalAli', selector: `#${alignmentSaveId}`, located: true, matches: 1, enabled: true }),
      expect.objectContaining({ stage: 'saveClick' }),
      expect.objectContaining({ stage: 'saveResponse', httpStatus: 200, ok: true }),
      expect.objectContaining({ stage: 'finishSaveResponse' }),
      expect.objectContaining({ stage: 'saveValidation', visibleMessages: 0 }),
      expect.objectContaining({ stage: 'save', elapsedMs: expect.any(Number) }),
      expect.objectContaining({ stage: 'openEditor', elapsedMs: expect.any(Number) })
    ]);
    expect(saveAndExit).toHaveBeenCalledOnce();
    expect(fillField).toHaveBeenCalledOnce();
  });

  it('opens the listing once for a multi-player confirmation and reloads the validated URL after each save', async () => {
    const { client, directoryPage, matchPage, steps } = mockAlignmentClient('panel');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const snapshot: MatchStatsSnapshot = {
      target, source: { matchId: 'replay-demo', revision: 1 }, players: [
        { playerId: 'replay-a', gesdepPlayer: { idjug: 'profile-a', editorPlayerId: '51' }, current: player.current, proposed: { minutes: 30 } },
        { playerId: 'replay-b', gesdepPlayer: { idjug: 'profile-b', editorPlayerId: '52' }, current: player.current, proposed: { minutes: 40 } }
      ]
    };
    const confirm = new ConfirmMatchStats(client, {
      issue: vi.fn(),
      withMatch: async (_matchId, operation) => operation({
        claim: async () => ({ snapshot, progress: null }),
        saveProgress: async () => {}
      })
    });

    const result = await confirm.execute(target.teamId, target.matchId, 'test', 'preview-demo', 'operation-demo');

    expect(result).toMatchObject({ status: 'verified', fields: [
      { playerId: 'replay-a', field: 'minutes', observed: 30, status: 'verified' },
      { playerId: 'replay-b', field: 'minutes', observed: 40, status: 'verified' }
    ] });
    expect(directoryPage.goto).toHaveBeenCalledOnce();
    expect(matchPage.selectOption).toHaveBeenCalledOnce();
    expect(matchPage.close).toHaveBeenCalledOnce();
    expect(steps).toEqual([
      'listing', 'detail', 'editor:51', 'detail', 'editor:52',
      'detail', 'editor:51', 'save:51', 'detail', 'editor:51',
      'detail', 'editor:52', 'save:52', 'detail', 'editor:52'
    ]);
    const detailUrls = matchPage.goto.mock.calls.slice(1).map(([url]) => url);
    expect(new Set(detailUrls).size).toBe(1);
    expect(new URL(detailUrls[0]).searchParams.get('idp')).toBe(target.matchId);
    expect(new URL(detailUrls[0]).searchParams.get('vb')).toBe('context-demo');
    const timedStages = ['openMatch', 'readAlignment', 'openEditor', 'save', 'reread'];
    const timings = info.mock.calls.map(([event]) => event as { stage: string; elapsedMs: number; playerIndex?: number })
      .filter(event => timedStages.includes(event.stage));
    expect(timings.map(({ stage, playerIndex }) => [stage, playerIndex])).toEqual([
      ['openMatch', undefined], ['readAlignment', undefined],
      ['openEditor', 1], ['save', 1], ['reread', 1], ['openEditor', 2], ['save', 2], ['reread', 2]
    ]);
    for (const timing of timings) expect(timing.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('rejects a different player ID in the reopened editor before filling or submitting', async () => {
    const { client, fillField, saveAndExit } = mockAlignmentClient('panel');

    await client.withLiveMatch(target, async match => {
      const [expected] = await match.readAlignment();
      await expect(match.savePlayerStats({ ...expected, editorPlayerId: '52' }, { minutes: 30 }))
        .rejects.toMatchObject({ code: 'ALIGNMENT_CHANGED' });
    });

    expect(fillField).not.toHaveBeenCalled();
    expect(saveAndExit).not.toHaveBeenCalled();
  });

  it('stops without saving when btnAliGuarda is missing inside the editor', async () => {
    const { client, matchPage, saveAndExit } = mockAlignmentClient('panel', { saveControl: '', outsideEditor: alignmentSaveControl });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(saveMinutes(client, 30)).rejects.toThrow('Se esperaba un único control');

    expect(saveAndExit).not.toHaveBeenCalled();
    expect(matchPage.waitForResponse).toHaveBeenCalledOnce(); // Team filter only.
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveButton', selector: `#${alignmentSaveId}`, matches: 0 }), expect.any(String));
  });

  it.each([
    { state: 'duplicated', control: alignmentSaveControl.repeat(2), log: { matches: 2 } },
    { state: 'hidden', control: alignmentSaveControl.replace('<input', '<input hidden'), log: { matches: 1, error: { kind: 'timeout' } } },
    { state: 'disabled', control: alignmentSaveControl.replace('<input', '<input disabled'), log: { matches: 1, enabled: false } }
  ])('stops without saving when btnAliGuarda is $state', async ({ control, log }) => {
    const { client, matchPage, saveAndExit } = mockAlignmentClient('panel', { saveControl: control });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(saveMinutes(client, 30)).rejects.toThrow();

    expect(saveAndExit).not.toHaveBeenCalled();
    expect(matchPage.waitForResponse).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveButton', ...log }), expect.any(String));
  });

  it('logs a failed control readback and does not click with a different value', async () => {
    const { client, fillField, saveAndExit } = mockAlignmentClient('panel');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    fillField.mockImplementationOnce(() => {});

    await expect(saveMinutes(client, 30)).rejects.toThrow('El control no contiene el valor propuesto');

    expect(info).toHaveBeenCalledWith(expect.objectContaining({ stage: 'controlRead', observed: 25, matchesProposal: false }), expect.any(String));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'controlRead', field: 'minutes' }), expect.any(String));
    expect(saveAndExit).not.toHaveBeenCalled();
  });

  it('distinguishes a failed click from a timeout after a completed click', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const failedClick = mockAlignmentClient('panel');
    failedClick.saveAndExit.mockImplementationOnce(() => { throw new errors.TimeoutError('private click detail'); });
    await expect(saveMinutes(failedClick.client, 30)).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveClick', error: { kind: 'timeout' } }), expect.any(String));

    const { client, matchPage, validationMessages, saveAndExit } = mockAlignmentClient('panel');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    validationMessages.mockResolvedValue(['Formato inválido para Jugador Reservado']);
    matchPage.waitForResponse.mockResolvedValueOnce({ finished: async () => null }).mockImplementationOnce(async predicate => {
      expect(predicate({ url: () => new URL('/another-post-target', matchPage.url()).href,
        request: () => ({ method: () => 'POST' }) })).toBe(false);
      throw new errors.TimeoutError('private cookie marker');
    });

    await expect(saveMinutes(client, 30)).rejects.toThrow();

    expect(saveAndExit).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveClick' }), expect.any(String));
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveValidation', visibleMessages: 1,
      categories: ['invalidValue'] }), expect.any(String));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ stage: 'saveResponse', otherPathPostResponses: 1,
      error: { kind: 'timeout' } }), expect.any(String));
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toMatch(/Jugador Reservado|private cookie marker|private click detail/);
  });
});
