import { describe, expect, it } from 'vitest';
import { assertMatchScope, parseCurrentMatchStat, readAlignmentRows, resolveLiveMatchUrl } from '../src/gesdep/parsers/matchAlignmentParser.js';

const listUrl = 'https://gesdep.example/v3/forms/competitions/frmpartidos.aspx';
const row = '<tr onclick="document.location = &quot;frmpartidomtn.aspx?vb=context-demo&amp;idp=match-demo&quot;"><td></td></tr>';
const listing = (rows: string) => `<span id="ctl00_ContentPlaceHolder1_lblLista"><table>${rows}</table></span>`;
const emptyLegacy = '<span id="ctl00_ContentPlaceHolder1_lblAlineacion"></span>';
const alignmentPanel = (tables: string) => `<div id="ctl00_ContentPlaceHolder1_pnlManteni">
  <div class="cuerpopanel">
    <span onclick="btnSubmitAli_Click(999)">Control de prueba</span>
    <div class="table-responsive">${tables}</div>
  </div>
</div>`;
const alignmentTable = (rows: string) => `<table class="table table-bordered table-condensed">
  <tr><th>Dorsal</th><th>Deportista</th></tr>${rows}
</table>`;

describe('live match alignment parsing', () => {
  it('resolves the genuine live idp and retains the observed navigation context', () => {
    expect(resolveLiveMatchUrl(listing(row), listUrl, 'match-demo').searchParams.get('vb')).toBe('context-demo');
    expect(() => resolveLiveMatchUrl(listing(row), listUrl, 'other')).toThrow(expect.objectContaining({ code: 'MATCH_NOT_FOUND' }));
  });

  it('rejects ambiguous matches and never follows a link to another origin', () => {
    expect(() => resolveLiveMatchUrl(listing(row + row), listUrl, 'match-demo'))
      .toThrow(expect.objectContaining({ code: 'AMBIGUOUS_MATCH' }));
    expect(() => resolveLiveMatchUrl(listing(row.replace('frmpartidomtn.aspx', 'https://other.example/frmpartidomtn.aspx')),
      listUrl, 'match-demo')).toThrow(expect.objectContaining({ code: 'MATCH_NOT_FOUND' }));
  });

  it('checks the live scope and reads only existing alignment rows', () => {
    const html = `<span id="ctl00_lblTemporada">CLUB TEST TEMPORADA 2026-27</span>
      <select id="ctl00_ContentPlaceHolder1_cmbEquipos"><option value="team-demo" selected>Club Test</option></select>
      <span id="ctl00_ContentPlaceHolder1_lblAlineacion"><table>
        <tr><td>Dorsal</td><td>Deportista</td></tr>
        <tr onclick="btnSubmitAli_Click(123)"><td>07</td><td>J. - Jugador de prueba</td></tr>
      </table></span>`;
    expect(() => assertMatchScope(html, 'team-demo', '2026-27')).not.toThrow();
    expect(() => assertMatchScope(html, 'team-demo', '2025-26')).toThrow(expect.objectContaining({ code: 'MATCH_SCOPE_MISMATCH' }));
    expect(readAlignmentRows(html)).toEqual([{ handler: 'btnSubmitAli_Click(123)', shirtNumber: '07', name: 'J. - Jugador de prueba' }]);
    expect(['', '0', '060', '31:12'].map(parseCurrentMatchStat)).toEqual([null, 0, 60, '31:12']);
  });

  it('reads the player table in the panel when the legacy container is empty', () => {
    const html = emptyLegacy + alignmentPanel(alignmentTable('') + alignmentTable(`
      <tr onclick="btnSubmitAli_Click(101)"><td>07</td><td>Jugador de prueba A</td><td>25</td></tr>
      <tr onclick="btnSubmitAli_Click(102)"><td>10</td><td>Jugador de prueba B</td><td>40</td></tr>
    `));

    expect(readAlignmentRows(html)).toEqual([
      { handler: 'btnSubmitAli_Click(101)', shirtNumber: '07', name: 'Jugador de prueba A' },
      { handler: 'btnSubmitAli_Click(102)', shirtNumber: '10', name: 'Jugador de prueba B' }
    ]);
  });

  it('rejects multiple tables with editable players', () => {
    const html = emptyLegacy + alignmentPanel(
      alignmentTable('<tr onclick="btnSubmitAli_Click(101)"><td>07</td><td>Jugador de prueba A</td></tr>') +
      alignmentTable('<tr onclick="btnSubmitAli_Click(102)"><td>10</td><td>Jugador de prueba B</td></tr>')
    );

    expect(() => readAlignmentRows(html)).toThrow(expect.objectContaining({ code: 'AMBIGUOUS_ALIGNMENT' }));
  });

  it('accepts empty alignments and rejects a page without alignment markup', () => {
    expect(readAlignmentRows(emptyLegacy)).toEqual([]);
    expect(readAlignmentRows(alignmentPanel(alignmentTable('')))).toEqual([]);
    expect(() => readAlignmentRows('')).toThrow('No se pudo identificar la alineación del partido');
  });
});
