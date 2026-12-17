const ExcelJS = require('exceljs');
const fs = require('fs');
const OUT = process.argv[2], LOGO = process.argv[3];
// optional 3rd argument: JSON file { client, csm, blank } -> per-client copy (no sample rows, client + CSM filled in)
const OPT = process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8').replace(/^﻿/, '')) : {};

const PURPLE = 'FF3A2F3C', PLUM = 'FF5A3A6B', TAUPE = 'FFB9A99B', GOLD = 'FFC9A86A', IVORY = 'FFFAF7F0', CREAM = 'FFF3EDE2', LINE = 'FFE3DACD',
  GREEN = 'FF2E7D4F', AMBER = 'FFB7791F', RED = 'FFB23A3A', BLUE = 'FF2A5B8F', INK = 'FF2B2B2B', MUTED = 'FF7A6A5C', WHITE = 'FFFFFFFF';
const FONT = 'Calibri';
const solid = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const wb = new ExcelJS.Workbook();
wb.creator = 'Kensington Corporate'; wb.title = 'Client Communication Log';
const logoId = wb.addImage({ filename: LOGO, extension: 'png' });

// ---------- hidden lists ----------
wb.views = [{ activeTab: 0, firstSheet: 0, x: 0, y: 0, width: 20000, height: 20000, visibility: 'visible' }];

// ---------- Task Tracker layout ----------
const FIRST = 5, LAST = OPT.rows ? 700 : 300;
const tCols = [['Action Items', 36], ['Assigned To', 18], ['Priority', 12], ['Completed/Pending', 22], ['Added By', 12], ['Date Added', 14], ['Date Completed', 16], ['Days to Resolve', 14], ['Meeting Notes', 90]].concat(OPT.rows ? [['Client Notes', 60]] : []);
// column letters: A item, B owner, C priority, D status, E added by, F date added, G date completed, H days to resolve, I notes (J spacer, K = hidden helper)
// Date Added / Date Completed are stamped automatically by the Power Automate flow (see POWER-AUTOMATE-FLOW.md); people can also type them.
const HELP = String.fromCharCode(64 + tCols.length + 2);
const TT = c => `'Task Tracker'!$${c}$${FIRST}:$${c}$${LAST}`;

function banner(ws, title, subtitle, lastCol, titleCol) {
  ws.getRow(1).height = 50; ws.getRow(2).height = 24; ws.getRow(3).height = 4;
  for (let c = 1; c <= lastCol; c++) { ws.getCell(1, c).fill = solid(PURPLE); ws.getCell(2, c).fill = solid(PURPLE); ws.getCell(3, c).fill = solid(GOLD); }
  ws.addImage(logoId, { tl: { col: 0.12, row: 0.2 }, ext: { width: 250, height: 38.5 } });
  const tc = ws.getCell(1, titleCol); tc.value = title; tc.font = { name: FONT, size: 20, bold: true, color: { argb: CREAM } }; tc.alignment = { vertical: 'middle' };
  const s = ws.getCell(2, 1); s.value = subtitle; s.font = { name: FONT, size: 10, italic: true, color: { argb: 'FFD9CDBE' } }; s.alignment = { vertical: 'middle', indent: 1 };
}
function styleHeader(ws, row, n) {
  ws.getRow(row).height = 32;
  for (let c = 1; c <= n; c++) {
    const h = ws.getCell(row, c); h.fill = solid(PLUM);
    h.font = { name: FONT, size: 11, bold: true, color: { argb: CREAM } };
    h.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true, indent: 0 };
    h.border = { bottom: { style: 'medium', color: { argb: GOLD } } };
  }
}
let pr = 1;
const chip = (ws, ref, formulaOrText, fill, font, isFormula) => ws.addConditionalFormatting({ ref, rules: [isFormula
  ? { type: 'expression', formulae: [formulaOrText], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: fill } }, font: { bold: true, color: { argb: font } } }, priority: pr++ }
  : { type: 'cellIs', operator: 'equal', formulae: [`"${formulaOrText}"`], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: fill } }, font: { bold: true, color: { argb: font } } }, priority: pr++ }] });
const zebra = (ws, ref, first, lastCol) => ws.addConditionalFormatting({ ref, rules: [
  { type: 'expression', formulae: [`AND(MOD(ROW(),2)=0,$A${first}<>"")`], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFF7F2E9' } }, border: { bottom: { style: 'thin', color: { argb: LINE } } } }, priority: pr++ },
  { type: 'expression', formulae: [`$A${first}<>""`], style: { border: { bottom: { style: 'thin', color: { argb: LINE } } } }, priority: pr++ }] });
const d = (y, m, dd) => new Date(Date.UTC(y, m - 1, dd));

// ---------- Dashboard (created first so it is the first tab) ----------
const D = wb.addWorksheet('Dashboard', { views: [{ showGridLines: false }], properties: { tabColor: { argb: GOLD } } });
const T = wb.addWorksheet('Task Tracker', { views: [{ state: 'frozen', ySplit: 4, xSplit: 1, showGridLines: false }], properties: { tabColor: { argb: PURPLE } } });
const M = wb.addWorksheet('Meeting Log', { views: [{ state: 'frozen', ySplit: 4, showGridLines: false }], properties: { tabColor: { argb: TAUPE } } });

// ---------- Task Tracker ----------
tCols.forEach(([, w], i) => { T.getColumn(i + 1).width = w; });
T.getColumn(tCols.length + 1).width = 3; T.getColumn(tCols.length + 2).width = 6; T.getColumn(tCols.length + 2).hidden = true;
banner(T, 'Task Tracker', 'Add anything you want to cover at the next meeting. Both Kensington and the client can add and update rows.', tCols.length, 2);
const sample = [
  ['Sample: Review quarterly travel spend report', 'CSM name', 'Medium', 'Pending', 'CSM', d(2026, 11, 10), null, null, '10-Nov-2026: Reviewed Q3 spend. Client asked for a breakdown by department.\n20-Nov-2026: Report in progress, due before the next meeting.'],
  ['Sample: Add new traveller group to profile', 'Client contact', 'High', 'In Progress', 'Client', d(2026, 11, 18), null, null, '18-Nov-2026: Client to send the list of new travellers.'],
  ['Sample: Renew preferred hotel rates', 'CSM name', 'Low', 'Completed', 'CSM', d(2026, 11, 1), d(2026, 11, 5), null, '05-Nov-2026: Rates confirmed for the coming year.'],
];
T.addTable({ name: 'TaskTracker', ref: 'A4', headerRow: true, totalsRow: false, style: { theme: 'TableStyleLight1', showRowStripes: false }, columns: tCols.map(([name]) => ({ name, filterButton: true })), rows: OPT.rows ? OPT.rows : OPT.blank ? [tCols.map(() => null)] : sample });
styleHeader(T, 4, tCols.length);
const center = new Set([3, 4, 5, 6, 7, 8]);
for (let r = FIRST; r <= LAST; r++) {
  for (let c = 1; c <= tCols.length; c++) {
    const cell = T.getCell(r, c);
    cell.font = { name: FONT, size: 11, bold: c === 1, color: { argb: c === 1 ? PURPLE : INK } };
    cell.alignment = { vertical: 'top', wrapText: true, horizontal: center.has(c) ? 'center' : 'left', indent: c === 1 ? 0 : 0 };
  }
  // hidden helper (column H): running number of open items, feeds the Dashboard list
  T.getCell(r, tCols.length + 2).value = { formula: `IF(AND($D${r}<>"Completed",$A${r}<>""),COUNTIFS($D$${FIRST}:$D${r},"<>Completed",$A$${FIRST}:$A${r},"<>"),"")` };
  T.getCell(r, 6).numFmt = 'dd-mmm-yyyy'; T.getCell(r, 7).numFmt = 'dd-mmm-yyyy';
  T.getCell(r, 6).dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, showErrorMessage: true, errorTitle: 'Date', error: 'Enter a date, for example 2026-12-08.', formulae: [new Date(Date.UTC(2020, 0, 1))] };
  T.getCell(r, 7).dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, showErrorMessage: true, errorTitle: 'Date', error: 'Enter a date, for example 2026-12-08.', formulae: [new Date(Date.UTC(2020, 0, 1))] };
  // days it took to resolve = Date Completed - Date Added (blank until both exist)
  T.getCell(r, 8).value = { formula: `IF(AND($F${r}<>"",$G${r}<>"",$G${r}>=$F${r}),$G${r}-$F${r},"")` }; T.getCell(r, 8).numFmt = '0';
  T.getCell(r, 3).dataValidation = { type: 'list', allowBlank: true, formulae: ['Lists!$B$2:$B$4'] };
  T.getCell(r, 4).dataValidation = { type: 'list', allowBlank: true, formulae: ['Lists!$A$2:$A$4'] };
  T.getCell(r, 5).dataValidation = { type: 'list', allowBlank: true, formulae: ['Lists!$C$2:$C$4'] };
}
const R = c => `${c}${FIRST}:${c}${LAST}`;
chip(T, R('D'), 'Completed', 'FFDDEFE3', 'FF1F6B3F'); chip(T, R('D'), 'Pending', 'FFFBEBCB', 'FF8A5A0B'); chip(T, R('D'), 'In Progress', 'FFDDE8F5', 'FF2A5B8F');
chip(T, R('C'), 'High', 'FFF6D9D9', 'FF9B2C2C'); chip(T, R('C'), 'Medium', 'FFFBEBCB', 'FF8A5A0B'); chip(T, R('C'), 'Low', 'FFE6EFE8', 'FF2E6B47');
chip(T, R('E'), 'Client', 'FFEADFF0', 'FF5A3A6B');
zebra(T, `A${FIRST}:${String.fromCharCode(64 + tCols.length)}${LAST}`, FIRST, tCols.length);

// ---------- Meeting Log ----------
const mCols = [['Date', 14], ['Action Item', 42], ['Update / Notes', 84], ['Entered By', 18], ['Kensington or Client', 20]];
mCols.forEach(([, w], i) => { M.getColumn(i + 1).width = w; });
banner(M, 'Meeting Log', 'One row per dated update. Pick the related Action Item from the list so everything stays linked.', mCols.length, 3);
M.addTable({ name: 'MeetingLog', ref: 'A4', headerRow: true, totalsRow: false, style: { theme: 'TableStyleLight1', showRowStripes: false }, columns: mCols.map(([name]) => ({ name, filterButton: true })), rows: OPT.blank ? [mCols.map(() => null)] : [
  [d(2026, 11, 10), 'Sample: Review quarterly travel spend report', 'Reviewed Q3 spend. Client asked for a breakdown by department.', 'CSM name', 'Kensington'],
  [d(2026, 11, 20), 'Sample: Review quarterly travel spend report', 'Report in progress, due before the next meeting.', 'CSM name', 'Kensington'],
  [d(2026, 11, 18), 'Sample: Add new traveller group to profile', 'Client to send the list of new travellers.', 'Client contact', 'Client'],
] });
styleHeader(M, 4, mCols.length);
for (let r = 5; r <= 400; r++) {
  for (let c = 1; c <= mCols.length; c++) { const cell = M.getCell(r, c); cell.font = { name: FONT, size: 11, color: { argb: INK } }; cell.alignment = { vertical: 'top', wrapText: true, horizontal: c === 1 || c === 5 ? 'center' : 'left' }; }
  M.getCell(r, 1).numFmt = 'dd-mmm-yyyy';
  M.getCell(r, 2).dataValidation = { type: 'list', allowBlank: true, showErrorMessage: false, formulae: [`'Task Tracker'!$A$${FIRST}:$A$${LAST}`] };
  M.getCell(r, 5).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Kensington,Client"'] };
}
chip(M, 'E5:E400', 'Client', 'FFEADFF0', 'FF5A3A6B'); chip(M, 'E5:E400', 'Kensington', 'FFE8E1F0', 'FF3A2F3C');
zebra(M, 'A5:E400', 5, 5);

// ---------- Dashboard ----------
[2, 21, 21, 21, 21, 21, 21, 2, 9].forEach((w, i) => { D.getColumn(i + 1).width = w; });
D.getColumn(9).hidden = true;
const LASTROW = 40;
for (let r = 1; r <= LASTROW; r++) for (let c = 1; c <= 8; c++) D.getCell(r, c).fill = solid(IVORY);
D.getRow(1).height = 60; D.getRow(2).height = 34; D.getRow(3).height = 5;
for (let r = 1; r <= 2; r++) for (let c = 1; c <= 8; c++) D.getCell(r, c).fill = solid(PURPLE);
for (let c = 1; c <= 8; c++) D.getCell(3, c).fill = solid(GOLD);
D.addImage(logoId, { tl: { col: 1.05, row: 0.2 }, ext: { width: 300, height: 46.2 } });
D.mergeCells('B2:G2');
const hs = D.getCell('B2'); hs.value = 'CLIENT COMMUNICATION LOG   ·   Open items and meeting notes'; hs.font = { name: FONT, size: 11, bold: true, color: { argb: 'FFD9CDBE' } }; hs.alignment = { vertical: 'middle' };

const lbl = (addr, text) => { const c = D.getCell(addr); c.value = text; c.font = { name: FONT, size: 9, bold: true, color: { argb: GOLD } }; c.alignment = { vertical: 'bottom' }; };
D.getRow(5).height = 8; D.getRow(6).height = 18; D.getRow(7).height = 40;
lbl('B6', 'CLIENT'); D.mergeCells('B7:D7'); const cn = D.getCell('B7'); cn.value = OPT.client || 'Type the client name here'; cn.font = { name: FONT, size: 26, bold: true, color: { argb: PURPLE } }; cn.alignment = { vertical: 'middle' };
lbl('E6', 'KENSINGTON CSM'); D.mergeCells('E7:F7'); const cs = D.getCell('E7'); cs.value = OPT.csm || 'CSM name'; cs.font = { name: FONT, size: 16, color: { argb: PLUM } }; cs.alignment = { vertical: 'middle' };
lbl('G6', 'NEXT MEETING'); const nm = D.getCell('G7'); nm.numFmt = 'ddd, dd-mmm-yyyy'; nm.font = { name: FONT, size: 16, color: { argb: PLUM } }; nm.alignment = { vertical: 'middle', horizontal: 'left' };
for (let c = 2; c <= 7; c++) D.getCell(7, c).border = { bottom: { style: 'medium', color: { argb: GOLD } } };

// KPI tiles
const tiles = [
  ['B', 'OPEN ITEMS', `COUNTA(${TT('A')})-COUNTIF(${TT('D')},"Completed")`, PURPLE],
  ['C', 'COMPLETED', `COUNTIF(${TT('D')},"Completed")`, GREEN],
  ['D', 'HIGH PRIORITY', `COUNTIFS(${TT('C')},"High",${TT('D')},"<>Completed")`, RED],
  ['E', 'IN PROGRESS', `COUNTIF(${TT('D')},"In Progress")`, BLUE],
  ['F', 'PENDING', `COUNTIF(${TT('D')},"Pending")`, AMBER],
  ['G', 'ADDED BY CLIENT', `COUNTIFS(${TT('E')},"Client",${TT('D')},"<>Completed")`, PLUM],
];
D.getRow(8).height = 10; D.getRow(9).height = 24; D.getRow(10).height = 56; D.getRow(11).height = 18;
for (const [col, label, f, color] of tiles) {
  const a = D.getCell(`${col}9`); a.value = label; a.fill = solid(color); a.font = { name: FONT, size: 9, bold: true, color: { argb: WHITE } }; a.alignment = { horizontal: 'center', vertical: 'middle' };
  a.border = { left: { style: 'thick', color: { argb: IVORY } }, right: { style: 'thick', color: { argb: IVORY } } };
  const b = D.getCell(`${col}10`); b.value = { formula: f }; b.fill = solid(WHITE); b.font = { name: FONT, size: 32, bold: true, color: { argb: color } }; b.alignment = { horizontal: 'center', vertical: 'middle' };
  b.border = { left: { style: 'thick', color: { argb: IVORY } }, right: { style: 'thick', color: { argb: IVORY } } };
  const cap = D.getCell(`${col}11`); cap.fill = solid(WHITE); cap.border = { bottom: { style: 'medium', color: { argb: color } }, left: { style: 'thick', color: { argb: IVORY } }, right: { style: 'thick', color: { argb: IVORY } } };
}
// progress
D.getRow(12).height = 12; D.getRow(13).height = 26;
lbl('B13', 'OVERALL PROGRESS'); D.getCell('B13').alignment = { vertical: 'middle' };
D.mergeCells('C13:F13');
const pct = `IF(COUNTA(${TT('A')})=0,0,COUNTIF(${TT('D')},"Completed")/COUNTA(${TT('A')}))`;
const pb = D.getCell('C13'); pb.value = { formula: `REPT("█",ROUND(${pct}*40,0))&REPT("░",40-ROUND(${pct}*40,0))` }; pb.font = { name: FONT, size: 14, color: { argb: GREEN } }; pb.alignment = { vertical: 'middle', horizontal: 'left' };
const pp = D.getCell('G13'); pp.value = { formula: pct }; pp.numFmt = '0%'; pp.font = { name: FONT, size: 16, bold: true, color: { argb: GREEN } }; pp.alignment = { vertical: 'middle', horizontal: 'left' };

// average days to resolve (from the Task Tracker's Days to Resolve column)
D.getRow(14).height = 18;
D.mergeCells('B14:F14');
const av = D.getCell('B14'); av.value = { formula: `"Average days to resolve:  "&IF(COUNT(${TT('H')})=0,"not enough data yet",ROUND(AVERAGE(${TT('H')}),1)&" days  ("&COUNT(${TT('H')})&" resolved)")` };
av.font = { name: FONT, size: 10, italic: true, color: { argb: MUTED } }; av.alignment = { vertical: 'middle', horizontal: 'left' };

// agenda
const sec = (row, text, right) => {
  D.getRow(row).height = 24;
  const c = D.getCell(`B${row}`); c.value = text; c.font = { name: FONT, size: 12, bold: true, color: { argb: PURPLE } }; c.alignment = { vertical: 'middle' };
  for (let k = 2; k <= 7; k++) D.getCell(row, k).border = { bottom: { style: 'thin', color: { argb: TAUPE } } };
  if (right) { const r2 = D.getCell(`G${row}`); r2.value = right; r2.font = { name: FONT, size: 10, color: { argb: MUTED }, italic: true }; r2.alignment = { horizontal: 'right', vertical: 'middle' }; }
};
sec(15, 'OPEN ITEMS TO DISCUSS', null);
D.getCell('G15').value = { formula: `(COUNTA(${TT('A')})-COUNTIF(${TT('D')},"Completed"))&" item(s)"` };
D.getCell('G15').font = { name: FONT, size: 10, color: { argb: MUTED }, italic: true }; D.getCell('G15').alignment = { horizontal: 'right', vertical: 'middle' };
D.mergeCells('B16:D16'); D.getRow(16).height = 22;
[['B16', 'Action item'], ['E16', 'Owner'], ['F16', 'Priority'], ['G16', 'Status']].forEach(([a, t]) => { const c = D.getCell(a); c.value = t; });
for (let c = 2; c <= 7; c++) { const h = D.getCell(16, c); h.fill = solid(PLUM); h.font = { name: FONT, size: 10, bold: true, color: { argb: CREAM } }; h.alignment = { vertical: 'middle', horizontal: c >= 6 ? 'center' : 'left', indent: c === 2 ? 1 : 0 }; }
const AG0 = 17, AGN = 12;
for (let i = 0; i < AGN; i++) {
  const r = AG0 + i; D.getRow(r).height = 22; D.mergeCells(`B${r}:D${r}`);
  const n = i + 1;
  D.getCell(`I${r}`).value = { formula: `IFERROR(MATCH(${n},${TT(HELP)},0),"")` };
  D.getCell(`B${r}`).value = { formula: `IF($I${r}="","",INDEX(${TT('A')},$I${r}))` };
  D.getCell(`E${r}`).value = { formula: `IF($I${r}="","",INDEX(${TT('B')},$I${r}))` };
  D.getCell(`F${r}`).value = { formula: `IF($I${r}="","",INDEX(${TT('C')},$I${r}))` };
  D.getCell(`G${r}`).value = { formula: `IF($I${r}="","",INDEX(${TT('D')},$I${r}))` };
  for (let c = 2; c <= 7; c++) { const cell = D.getCell(r, c); cell.fill = solid(WHITE); cell.font = { name: FONT, size: 11, color: { argb: INK }, bold: c === 2 }; cell.alignment = { vertical: 'middle', horizontal: c >= 6 ? 'center' : 'left', indent: c === 2 ? 1 : 0 }; cell.border = { bottom: { style: 'thin', color: { argb: LINE } } }; }
}
const agRange = c => `${c}${AG0}:${c}${AG0 + AGN - 1}`;
chip(D, agRange('F'), 'High', 'FFF6D9D9', 'FF9B2C2C'); chip(D, agRange('F'), 'Medium', 'FFFBEBCB', 'FF8A5A0B'); chip(D, agRange('F'), 'Low', 'FFE6EFE8', 'FF2E6B47');
chip(D, agRange('G'), 'Pending', 'FFFBEBCB', 'FF8A5A0B'); chip(D, agRange('G'), 'In Progress', 'FFDDE8F5', 'FF2A5B8F');
const emptyNote = D.getCell(`B${AG0 + AGN}`);
emptyNote.value = { formula: `IF((COUNTA(${TT('A')})-COUNTIF(${TT('D')},"Completed"))>${AGN},"+ "&((COUNTA(${TT('A')})-COUNTIF(${TT('D')},"Completed"))-${AGN})&" more open items on the Task Tracker","")` };
emptyNote.font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };

// owner table + how to use
const OR = AG0 + AGN + 2; // 31
sec(OR, 'OPEN ITEMS BY OWNER', null);
D.getCell(`E${OR}`).value = 'HOW TO USE'; D.getCell(`E${OR}`).font = { name: FONT, size: 12, bold: true, color: { argb: PURPLE } };
['Owner', 'Open', 'High'].forEach((t, i) => { const c = D.getCell(OR + 1, 2 + i); c.value = t; c.fill = solid(PLUM); c.font = { name: FONT, size: 10, bold: true, color: { argb: CREAM } }; c.alignment = { horizontal: i ? 'center' : 'left', vertical: 'middle', indent: i ? 0 : 1 }; });
D.getRow(OR + 1).height = 22;
for (let i = 0; i < 5; i++) {
  const r = OR + 2 + i; D.getRow(r).height = 20;
  const o = D.getCell(`B${r}`); o.value = OPT.owners ? (OPT.owners[i] || null) : i === 0 ? (OPT.csm || 'CSM name') : i === 1 && !OPT.blank ? 'Client contact' : null;
  D.getCell(`C${r}`).value = { formula: `IF(B${r}="","",COUNTIFS(${TT('B')},B${r},${TT('D')},"<>Completed"))` };
  D.getCell(`D${r}`).value = { formula: `IF(B${r}="","",COUNTIFS(${TT('B')},B${r},${TT('C')},"High",${TT('D')},"<>Completed"))` };
  for (let c = 2; c <= 4; c++) { const cell = D.getCell(r, c); cell.fill = solid(WHITE); cell.font = { name: FONT, size: 11, color: { argb: INK } }; cell.alignment = { vertical: 'middle', horizontal: c > 2 ? 'center' : 'left', indent: c === 2 ? 1 : 0 }; cell.border = { bottom: { style: 'thin', color: { argb: LINE } } }; }
}
D.getCell(`B${OR + 7}`).value = 'Type names exactly as in the Task Tracker (Assigned To).'; D.getCell(`B${OR + 7}`).font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
const how = ['1.  Add a row on the Task Tracker for anything to discuss.', '2.  Everything not yet Completed shows in the list above.', '3.  After the meeting, add a dated update in Meeting Notes.', '4.  Mark items Completed when done. They drop off the list.'];
how.forEach((t, i) => { const r = OR + 1 + i; D.mergeCells(`E${r}:G${r}`); const c = D.getCell(`E${r}`); c.value = t; c.font = { name: FONT, size: 10, color: { argb: INK } }; c.alignment = { vertical: 'middle', wrapText: true }; });
const nav = OR + 7;
D.getRow(nav + 1).height = 8;
const link = (addr, text, target) => { const c = D.getCell(addr); c.value = { text, hyperlink: `#'${target}'!A1` }; c.font = { name: FONT, size: 11, bold: true, underline: true, color: { argb: BLUE } }; };
D.getCell(`E${nav}`).value = 'Go to:'; D.getCell(`E${nav}`).font = { name: FONT, size: 10, bold: true, color: { argb: PURPLE } };
link(`F${nav}`, 'Task Tracker →', 'Task Tracker'); if (OPT.log) link(`G${nav}`, 'Meeting Log →', 'Meeting Log');
D.getCell(`B${nav + 2}`).value = 'Kensington Corporate   |   www.kensingtoncorporate.com'; D.getCell(`B${nav + 2}`).font = { name: FONT, size: 9, color: { argb: MUTED } };
for (let c = 2; c <= 7; c++) D.getCell(nav + 1, c).border = { top: { style: 'thin', color: { argb: TAUPE } } };

// Settings (hidden): tells the Power Automate flow WHICH CSM to email. CSMInfo reads the CSM name typed in Dashboard!E7 and looks up that
// person's email in CSMDirectory (type just "Mira" or the full name; it matches the start of the name). Only that one CSM is notified.
const S = wb.addWorksheet('Settings', { state: 'hidden' });
S.getColumn(1).width = 24; S.getColumn(2).width = 44; S.getColumn(4).width = 24; S.getColumn(5).width = 44;
S.addTable({ name: 'CSMDirectory', ref: 'A1', headerRow: true, totalsRow: false, style: { theme: 'TableStyleLight1', showRowStripes: false },
  columns: [{ name: 'CSM Name', filterButton: true }, { name: 'CSM Email', filterButton: true }],
  rows: [['Mira Seagram', 'mira.seagram@kensingtoncorporate.com'], ['Badi Hamrouni', 'badi.hamrouni@kensingtoncorporate.com'], ['Michael Beaucage', 'michael.beaucage@kensingtoncorporate.com']] });
S.addTable({ name: 'CSMInfo', ref: 'D1', headerRow: true, totalsRow: false, style: { theme: 'TableStyleLight1', showRowStripes: false },
  columns: [{ name: 'Dashboard CSM', filterButton: true }, { name: 'CSM Email', filterButton: true }], rows: [['', '']] });
S.getCell('D2').value = { formula: 'TRIM(Dashboard!E7)' };
S.getCell('E2').value = { formula: 'IF(D2="","",IFERROR(INDEX($B$2:$B$60,MATCH(D2&"*",$A$2:$A$60,0)),""))' };
S.getCell('G1').value = 'Add a new CSM: type their name and email in the next free row of the CSMDirectory table (columns A:B).'; S.getCell('G1').font = { italic: true, color: { argb: MUTED } };

// dropdown source lists: created last so Dashboard is the first sheet, hidden from view
const L = wb.addWorksheet('Lists', { state: 'veryHidden' });
const lists = { A: ['Status', 'Pending', 'In Progress', 'Completed'], B: ['Priority', 'High', 'Medium', 'Low'], C: ['Added By', 'Client', 'CSM', 'Legacy'], D: ['Next Meeting', 'Yes', 'No'] };
for (const [col, vals] of Object.entries(lists)) vals.forEach((v, i) => { L.getCell(`${col}${i + 1}`).value = v; });
if (!OPT.log) wb.removeWorksheet(M.id);   // Meeting Log is optional: pass {"log": true} in the JSON to include it
[D, T].concat(OPT.log ? [M] : []).forEach(ws => { ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }; });
wb.calcProperties = { fullCalcOnLoad: true };
wb.xlsx.writeFile(OUT).then(() => console.log('wrote', OUT));
