export const selectors = {
  login: {
    path: '/v3/login.aspx',
    username: '#txtNombre',
    password: '#txtContra',
    submit: '#btnEntrar',
    success: '#ctl00_lblUsuario'
  },
  teams: {
    path: '/v3/forms/competitions/frmEquipos.aspx',
    ready: '#ctl00_ContentPlaceHolder1_lblListaEqui',
    list: '#ctl00_ContentPlaceHolder1_lblListaEqui',
    item: '> div',
    link: '> a[href*="frmequipos.aspx?idequ="]',
    name: 'tr:first-child td:first-child',
    code: 'tr:first-child td:last-child',
    activePanelTitle: '#ctl00_ContentPlaceHolder1_lblEquipos',
    season: '#ctl00_lblTemporada',
    detailSummary: '#ctl00_ContentPlaceHolder1_lblDatos',
    detailPlayers: '#ctl00_ContentPlaceHolder1_lblListaJuga',
    detailPlayerRow: 'tr[onclick*="idjug="]',
    detailPlayerShortName: 'td:nth-child(2) > div:first-child',
    detailPlayerFullName: 'td:nth-child(2) > div:nth-child(2)'
  },
  players: {
    path: '/v3/forms/players/frmjugadores.aspx',
    ready: '.page-content-inner',
    card: '#ctl00_ContentPlaceHolder1_lblFichajug',
    headerRow: '#ctl00_ContentPlaceHolder1_lblFichajug table.table tr',
    sportFieldsTables: '#ctl00_ContentPlaceHolder1_lblFichajug .row table',
    statsTable: '#ctl00_ContentPlaceHolder1_lblFichajug .table-responsive table',
    otherSportData: '#ctl00_ContentPlaceHolder1_lblDeporOtrosDatos',
    observations: '#ctl00_ContentPlaceHolder1_txtObservaciones',
    positions: '#ctl00_ContentPlaceHolder1_lblPosiciones'
  },
  workStats: {
    path: '/v3/forms/technical/frmejerestadisticas.aspx',
    ready: '#ctl00_ContentPlaceHolder1_lblEstTraRea',
    team: '#ctl00_ContentPlaceHolder1_cmbEquipos',
    from: '#ctl00_ContentPlaceHolder1_txtDesde',
    to: '#ctl00_ContentPlaceHolder1_txtHasta',
    hideGesdepMethods: '#ctl00_ContentPlaceHolder1_chkOculta',
    search: '#ctl00_ContentPlaceHolder1_btnBusca',
    chart: '#graf3',
    top20: '#ctl00_ContentPlaceHolder1_lblTop20'
  },
  matchStats: {
    path: '/v3/forms/competitions/frmpartidos.aspx',
    ready: '#ctl00_ContentPlaceHolder1_lblCalresul',
    team: '#ctl00_ContentPlaceHolder1_cmbEquipos',
    competition: '#ctl00_ContentPlaceHolder1_cmbCompeticiones',
    resultAll: '#ctl00_ContentPlaceHolder1_verTodos',
    resultWon: '#ctl00_ContentPlaceHolder1_verGanados',
    resultDrawn: '#ctl00_ContentPlaceHolder1_verEmpatados',
    resultLost: '#ctl00_ContentPlaceHolder1_VerPerdidos',
    summary: '#ctl00_ContentPlaceHolder1_lblEstadisticas',
    list: '#ctl00_ContentPlaceHolder1_lblLista',
    chart: '#container'
  },
  matchDetail: {
    path: '/v3/forms/competitions/frmpartidomtn.aspx',
    alignment: '#ctl00_ContentPlaceHolder1_lblAlineacion',
    alignmentPanel: '#ctl00_ContentPlaceHolder1_pnlManteni',
    editor: '#modalAli',
    saveAndExit: '#ctl00_ContentPlaceHolder1_btnAliGuarda',
    validationMessage: '#modalAli :is([role="alert"], .alert-danger, .field-validation-error, .invalid-feedback, [id*="validator" i]):visible, .validation-summary-errors:visible',
    player: '#ctl00_ContentPlaceHolder1_cmbJugadores',
    minutes: '#ctl00_ContentPlaceHolder1_txtMinutos',
    goals: '#ctl00_ContentPlaceHolder1_txtGoles',
    yellowCards: '#ctl00_ContentPlaceHolder1_txtTAma',
    redCards: '#ctl00_ContentPlaceHolder1_txtRojas'
  }
};
