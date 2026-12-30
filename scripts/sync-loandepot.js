// Loan Depot progress sheet refresh (added 2026-12-23 for Vera).
//
// Source of truth : "2. ENVOY Traveller MasterSheet" (TRAV), rows whose Group ID starts with 1OEGLOA.
// Copy            : "LOAN DEPOT GROUPS" (LD, KCG MANAGER > Client Access, the purple sheet).
//
//  - master -> LD : new travellers are added; changed values are updated in the copied columns.
//  - LD -> master : Client Notes, Approved and Date Approved are Smartsheet cell links (LD is the source),
//                   so they are never written here. New rows get their 3 links created.
//  - master -> LD : Needs Review is a cell link (the master is the source; agents tick it there).
//  - LD.Row ID holds the master's Smartsheet row id (the master's own Row ID column is empty).
//  - Rows deleted on the master are left on LD and only reported.
//
// Env: SMARTSHEET_API_TOKEN (required). DRY_RUN=1 prints what would change and writes nothing.
// Node 18+, no dependencies.

const TOKEN = process.env.SMARTSHEET_API_TOKEN;
const DRY = process.env.DRY_RUN === '1';
const TRAV = 8780932377956228;
const LD = 2203845670424452;
const PREFIX = '1OEGLOA';
const EXCLUDE_GROUPS = new Set(['1OEGLOAFEB26DEN2']); // old wrong-year id, Vera named only the FEB27 groups
const LINKED = ['Client Notes', 'Approved', 'Date Approved']; // LD -> master, never written by this script
const MASTER_LINKED = ['Needs Review']; // master -> LD cell link (changed 2026-12-30, Vera: agents only use the master)
const SKIP = new Set(['Row ID', ...LINKED, ...MASTER_LINKED]);

if (!TOKEN) { console.error('SMARTSHEET_API_TOKEN is not set'); process.exit(1); }

async function api(method, path, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch('https://api.smartsheet.com/2.0' + path, {
      method,
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 2000 * (attempt + 1))); continue; }
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${json.errorCode} ${json.message}`);
    return json;
  }
  throw new Error(`${method} ${path} kept failing`);
}

const norm = (c) => {
  if (!c) return '';
  const ov = c.objectValue;
  if (ov && ov.objectType === 'CONTACT') return String(ov.email || '').toLowerCase();
  const v = c.value;
  if (v === undefined || v === null || v === false) return '';
  return String(v);
};
const toCell = (colId, c) => {
  if (!c || norm(c) === '') return { columnId: colId, value: null };
  const ov = c.objectValue;
  if (ov && ov.objectType === 'CONTACT') return { columnId: colId, objectValue: ov };
  return { columnId: colId, value: c.value };
};
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

(async () => {
  const [trav, ld] = await Promise.all([
    api('GET', `/sheets/${TRAV}?include=objectValue`),
    api('GET', `/sheets/${LD}?include=objectValue`),
  ]);
  const tId = {}, tTitle = {}, lId = {}, lTitle = {};
  trav.columns.forEach(c => { tId[c.title] = c.id; tTitle[c.id] = c.title; });
  ld.columns.forEach(c => { lId[c.title] = c.id; lTitle[c.id] = c.title; });
  const copyCols = ld.columns.map(c => c.title).filter(t => !SKIP.has(t) && tId[t]);

  const ldByMaster = new Map();
  for (const r of ld.rows) {
    const cell = r.cells.find(c => lTitle[c.columnId] === 'Row ID');
    if (cell && cell.value) ldByMaster.set(String(cell.value), r);
  }

  const wanted = [];
  for (const r of trav.rows) {
    const g = String((r.cells.find(c => tTitle[c.columnId] === 'Group ID') || {}).value || '').trim();
    if (g.toUpperCase().startsWith(PREFIX) && !EXCLUDE_GROUPS.has(g)) wanted.push(r);
  }

  const toAdd = [], toUpdate = [], toLink = [], toLinkLd = [];
  let changedCells = 0;
  for (const r of wanted) {
    const tc = {}; r.cells.forEach(c => { tc[tTitle[c.columnId]] = c; });
    const lr = ldByMaster.get(String(r.id));
    if (!lr) {
      const cells = [{ columnId: lId['Row ID'], value: String(r.id) }];
      for (const t of copyCols) if (norm(tc[t]) !== '') cells.push(toCell(lId[t], tc[t]));
      toAdd.push({ masterId: r.id, row: { toBottom: true, cells } });
      continue;
    }
    const lc = {}; lr.cells.forEach(c => { lc[lTitle[c.columnId]] = c; });
    const unlinkedLd = MASTER_LINKED.filter(t => !(lc[t] && lc[t].linkInFromCell));
    if (unlinkedLd.length) toLinkLd.push({ masterId: r.id, ldRowId: lr.id, titles: unlinkedLd });
    const diff = copyCols.filter(t => norm(tc[t]) !== norm(lc[t])).map(t => toCell(lId[t], tc[t]));
    if (diff.length) { toUpdate.push({ id: lr.id, cells: diff }); changedCells += diff.length; }
    const unlinked = LINKED.filter(t => !(tc[t] && tc[t].linkInFromCell));
    if (unlinked.length) toLink.push({ masterId: r.id, ldRowId: lr.id, titles: unlinked });
  }
  const wantedIds = new Set(wanted.map(r => String(r.id)));
  const orphans = [...ldByMaster.keys()].filter(k => !wantedIds.has(k));

  console.log(`master rows in scope: ${wanted.length}; on Loan Depot sheet: ${ldByMaster.size}`);
  console.log(`new rows to add: ${toAdd.length}; rows to update: ${toUpdate.length} (${changedCells} cells); rows missing links: ${toLink.length} to master, ${toLinkLd.length} to Loan Depot; on LD but no longer on master: ${orphans.length}`);
  if (DRY) { console.log('DRY_RUN=1: nothing written'); return; }

  for (const b of chunks(toUpdate, 100)) await api('PUT', `/sheets/${LD}/rows`, b);

  let added = [];
  for (const b of chunks(toAdd, 100)) {
    const res = await api('POST', `/sheets/${LD}/rows`, b.map(x => x.row));
    added = added.concat(res.result.map((r, i) => ({ masterId: b[i].masterId, ldRowId: r.id })));
  }
  for (const a of added) {
    toLink.push({ masterId: a.masterId, ldRowId: a.ldRowId, titles: LINKED });
    toLinkLd.push({ masterId: a.masterId, ldRowId: a.ldRowId, titles: MASTER_LINKED });
  }

  const ldLinkBody = toLinkLd.map(l => ({
    id: l.ldRowId,
    cells: l.titles.map(t => ({ columnId: lId[t], value: null, linkInFromCell: { sheetId: TRAV, rowId: l.masterId, columnId: tId[t] } })),
  }));
  for (const b of chunks(ldLinkBody, 50)) await api('PUT', `/sheets/${LD}/rows`, b);

  const linkBody = toLink.map(l => ({
    id: l.masterId,
    cells: l.titles.map(t => ({ columnId: tId[t], value: null, linkInFromCell: { sheetId: LD, rowId: l.ldRowId, columnId: lId[t] } })),
  }));
  for (const b of chunks(linkBody, 50)) await api('PUT', `/sheets/${TRAV}/rows`, b);

  console.log(`done: added ${added.length}, updated ${toUpdate.length}, linked ${linkBody.length}`);
  if (orphans.length) console.log('::warning::Rows on the Loan Depot sheet whose master row is gone (left in place): ' + orphans.join(', '));
})().catch(e => { console.error('::error::' + e.message); process.exit(1); });
