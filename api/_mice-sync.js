// MICE Group Traveller Intake Form (Excel) -> 2. ENVOY Traveller MasterSheet (Dany's team, 2026-12-04).
// Back to the form: only Agent Notes and Amgine Link, returned as `writeBack` for the flow to put in the cells.
// A Power Automate flow POSTs the workbook itself { file: <base64 .xlsx>, dryRun } to /api/reconcile-groups?mice=1.
// (Underscore file: not counted as a Vercel function.)
//
// - New traveller -> new row. Edited in the Excel -> only the changed fields are written, so a correction an agent made
//   in Smartsheet survives until the same field is changed in the Excel again.
// - "MICE Sync Data" (column added on first live run) remembers what the Excel last said for each row.
// - Never books anything (Ready to Book untouched), never deletes a row, never creates the example row.
import { inflateRawSync } from 'node:zlib';

export const ENVOY_SHEET = '8780932377956228';
const DATA_COL = 'MICE Sync Data';
const SOURCE = 'MICE Intake Form';

// Excel heading (text in brackets ignored) -> Smartsheet column
const MAP = {
  'group id': 'Group ID', 'last name': 'Last Name', 'first name': 'First Name', 'middle name': 'Middle Name',
  'date of birth': 'Date of Birth', 'email address': 'Email', 'gender': 'Gender', 'phone number': 'Phone Number',
  'seat preference': 'Seat Preference', 'global entry / tsa number': 'Global Entry Number', 'redress number': 'Redress Number',
  'departure airport': 'Departure Airport', 'departure date': 'Departure Date', 'departure time': 'Departure Time',
  'arrival airport': 'Arriving Airport', 'return date': 'Return Date', 'return time': 'Return Time',
  'airline loyalty programs': 'Airline Loyalty Programs', 'meal preference': 'Meal Preference', 'special assistance': 'Special Assistance',
  'guest last name': 'Guest Last Name', 'guest first name': 'Guest First Name', 'guest middle name': 'Guest Middle Name',
  'guest tsa number': 'Guest TSA Number', 'additional notes': 'Additional Notes',
};
// Agent Assigned, In Progress, Completed, Agent Notes and AMGINE Link belong to Kensington and are never read from the Excel.

const str = v => String(v ?? '').trim();
const low = v => str(v).toLowerCase().replace(/\s+/g, ' ');
const head = k => low(String(k).replace(/\([^)]*\)/g, ''));
const pad = n => String(n).padStart(2, '0');

function toDate(v) {
  const s = str(v);
  if (!s) return '';
  if (/^\d{4,6}(\.\d+)?$/.test(s)) { const n = Math.floor(Number(s)); return n > 1000 && n < 80000 ? new Date(Date.UTC(1899, 11, 30) + n * 86400000).toISOString().slice(0, 10) : null; }
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);                       // month/day/year
  if (m && +m[1] <= 12 && +m[2] <= 31) return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
  if (/[a-z]{3}/i.test(s) && /\d{4}/.test(s)) { const t = Date.parse(s + ' 12:00 UTC'); if (!isNaN(t)) return new Date(t).toISOString().slice(0, 10); }
  return null;   // not understood: left out and reported, never guessed
}
function toTime(v) {
  const s = str(v);
  if (/^0?\.\d+$/.test(s)) { const m = Math.round(Number(s) * 1440); return `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`; }
  return s;
}

// ---- read the .xlsx itself, so the team's workbook needs no Excel table and is never modified ----
function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('That is not an .xlsx file');
  const count = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const files = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    files[name] = () => { const d = buf.subarray(start, start + size); return (method === 0 ? d : inflateRawSync(d)).toString('utf8'); };
    p += 46 + nl + xl + cl;
  }
  return files;
}
const unxml = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
const textOf = xml => unxml([...String(xml).replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => m[1]).join(''));

// -> { rows: [ {heading: value} ], firstRow: Excel row number of rows[0] }
export function rowsFromXlsx(buf) {
  const f = unzip(buf);
  const shared = f['xl/sharedStrings.xml'] ? [...f['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => textOf(m[1])) : [];
  const sheets = Object.keys(f).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
  for (const name of sheets) {
    const grid = [];
    for (const r of f[name]().matchAll(/<row [^>]*?r="(\d+)"[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const cells = {};
      for (const c of (r[2] || '').matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const col = (c[1].match(/r="([A-Z]+)\d+"/) || [])[1], type = (c[1].match(/t="(\w+)"/) || [])[1], inner = c[2] || '';
        const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        const value = type === 's' ? shared[Number(v)] : type === 'inlineStr' ? textOf(inner) : type === 'e' ? '' : v === undefined ? '' : unxml(v);
        if (col && value !== '' && value !== undefined) cells[col] = value;
      }
      grid.push({ n: Number(r[1]), cells });
    }
    const header = grid.find(r => { const t = Object.values(r.cells).map(head); return t.includes('group id') && t.includes('last name'); });
    if (!header) continue;
    const rows = grid.filter(r => r.n > header.n).map(r => ({ n: r.n, data: Object.fromEntries(Object.entries(header.cells).map(([col, title]) => [title, r.cells[col] ?? ''])) }));
    return rows;
  }
  throw new Error('Could not find the heading row (GROUP ID, Last Name) in the workbook');
}

export function readRow(raw, index, rowNumber) {
  const vals = {}, problems = [];
  for (const [k, v] of Object.entries(raw || {})) {
    const col = MAP[head(k)];
    if (!col) continue;
    let x = str(v);
    if (/date/i.test(col)) { const d = toDate(v); if (d === null) { problems.push(`${col} "${x}" is not a date`); continue; } x = d; }
    else if (/time/i.test(col)) x = toTime(v);
    else if (col === 'Gender') x = /^f$/i.test(x) ? 'Female' : /^m$/i.test(x) ? 'Male' : x;
    vals[col] = x;
  }
  const empty = !['Last Name', 'First Name', 'Email'].some(c => vals[c]);
  const example = low(vals['Group ID']) === 'group id' || low(vals['Email']) === 'jane.smith@email.com';
  let skip = '';
  if (empty || example) skip = 'blank or example';
  else if (!vals['Group ID']) skip = 'no Group ID';
  else if (!vals['First Name'] || !vals['Last Name']) skip = 'first and last name are both needed';
  // what the form currently shows in the two Kensington-owned columns we fill back in
  const form = {};
  for (const [k, v] of Object.entries(raw || {})) { if (head(k) === 'agent notes') form.notes = str(v); if (head(k) === 'amgine link') form.link = str(v); }
  return { row: rowNumber || index + 1, vals, skip, problems, form };
}

const nameKey = v => [low(v['Group ID']), low(v['First Name']), low(v['Last Name'])].join('|');
const mailKey = v => v['Email'] && v['Date of Birth'] ? [low(v['Group ID']), low(v['Email']), v['Date of Birth']].join('|') : '';

export async function miceSync({ rows, file, dryRun, token }) {
  let numbers = [];
  if (file) { const read = rowsFromXlsx(Buffer.from(file, 'base64')); rows = read.map(r => r.data); numbers = read.map(r => r.n); }
  const ss = async (path, opts = {}) => {
    const r = await fetch(`https://api.smartsheet.com/2.0${path}`, { ...opts, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    const j = await r.json();
    if (!r.ok) throw new Error(`Smartsheet ${opts.method || 'GET'} ${path.split('?')[0]}: ${j.message || r.status}`);
    return j;
  };
  const out = { dryRun, rowsReceived: rows.length, created: [], updated: [], unchanged: 0, skipped: [], writeBack: [] };
  const wanted = [];
  rows.map((raw, i) => readRow(raw, i, numbers[i])).forEach(r => {
    if (r.skip === 'blank or example') return;
    if (r.skip) return out.skipped.push({ formRow: r.row, why: r.skip });
    if (r.problems.length) out.skipped.push({ formRow: r.row, why: r.problems.join('; ') + ' (rest of the row still synced)' });
    wanted.push(r);
  });
  if (!wanted.length) return out;

  let sheet = await ss(`/sheets/${ENVOY_SHEET}`);
  if (!sheet.columns.some(c => c.title === DATA_COL)) {
    out.columnToAdd = DATA_COL;
    if (!dryRun) { await ss(`/sheets/${ENVOY_SHEET}/columns`, { method: 'POST', body: JSON.stringify([{ title: DATA_COL, type: 'TEXT_NUMBER', index: sheet.columns.length }]) }); sheet = await ss(`/sheets/${ENVOY_SHEET}`); }
  }
  const colId = Object.fromEntries(sheet.columns.map(c => [c.title, c.id]));
  const titleOf = Object.fromEntries(sheet.columns.map(c => [c.id, c.title]));
  const existing = (sheet.rows || []).map(r => {
    const v = {};
    for (const c of r.cells) { const t = titleOf[c.columnId]; if (t) v[t] = str(c.value ?? c.displayValue); }
    let snap = null; try { snap = v[DATA_COL] ? JSON.parse(v[DATA_COL]) : null; } catch { snap = null; }
    return { id: r.id, v, snap };
  });
  const byName = new Map(), byMail = new Map();
  for (const e of existing) {
    for (const src of [e.snap, e.v]) {
      if (!src || !src['Group ID'] || !src['Last Name']) continue;
      if (!byName.has(nameKey(src))) byName.set(nameKey(src), e);
      if (e.snap && mailKey(src) && !byMail.has(mailKey(src))) byMail.set(mailKey(src), e);
    }
  }

  const cell = (col, value) => ({ columnId: colId[col], value, ...(value === '' ? {} : { strict: false }) });
  const adds = [], puts = [], seen = new Set(), claimed = new Set();
  for (const w of wanted) {
    const v = w.vals, key = nameKey(v), who = `${v['First Name']} ${v['Last Name']} (${v['Group ID']})`;
    if (seen.has(key)) { out.skipped.push({ formRow: w.row, why: `same traveller twice in the form: ${who}` }); continue; }
    seen.add(key);
    const hit = byName.get(key) || byMail.get(mailKey(v));   // second test catches a corrected name
    const data = colId[DATA_COL] ? [cell(DATA_COL, JSON.stringify(v))] : [];
    if (hit && !claimed.has(hit.id)) {
      claimed.add(hit.id);
      // Smartsheet -> form (Vera, 2026-12-04): Agent Notes and Amgine Link. Only non-empty values that differ; the flow's
      // Office Script re-checks the names on that row before writing, in case the form was sorted in between.
      const same = (a, b) => str(a).replace(/\r\n/g, '\n') === str(b).replace(/\r\n/g, '\n');
      const notes = str(hit.v['Agent Notes']), link = str(hit.v['Amgine Link']);
      const back = { row: w.row, first: v['First Name'], last: v['Last Name'], notes: notes && !same(notes, w.form.notes) ? notes : '', link: link && !same(link, w.form.link) ? link : '' };
      if (back.notes || back.link) out.writeBack.push(back);
      const changed = Object.keys(v).filter(col => colId[col] && (hit.snap
        ? v[col] !== str(hit.snap[col]) && v[col] !== str(hit.v[col])   // changed in the Excel since last time
        : v[col] && !str(hit.v[col])));                                 // row typed in by hand earlier: only fill its blanks
      const snapStale = JSON.stringify(v) !== JSON.stringify(hit.snap);
      if (!changed.length && !snapStale) { out.unchanged++; continue; }
      const cells = [...changed.map(col => cell(col, v[col])), ...data];
      if (changed.length) out.updated.push({ formRow: w.row, who, fields: changed }); else out.unchanged++;
      if (cells.length) puts.push({ id: hit.id, cells });
    } else {
      const cells = Object.keys(v).filter(col => colId[col] && v[col]).map(col => cell(col, v[col]));
      if (colId['Base Group ID']) cells.push(cell('Base Group ID', v['Group ID']));
      if (colId['Source']) cells.push(cell('Source', SOURCE));
      cells.push(...data);
      out.created.push({ formRow: w.row, who });
      adds.push({ toBottom: true, cells });
    }
  }
  if (dryRun) return out;
  if (adds.length) await ss(`/sheets/${ENVOY_SHEET}/rows`, { method: 'POST', body: JSON.stringify(adds) });
  for (let i = 0; i < puts.length; i += 200) await ss(`/sheets/${ENVOY_SHEET}/rows`, { method: 'PUT', body: JSON.stringify(puts.slice(i, i + 200)) });
  return out;
}
