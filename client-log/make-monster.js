// Builds the Monster log from the live MEC ROADMAP "Task Tracker" tab. node make-monster.js "<path to MEC ROADMAP.xlsx>"
const ExcelJS = require('exceljs'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
(async () => {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(process.argv[2]);
  const t = wb.getWorksheet('Task Tracker');
  const txt = (r, c) => { let x = r.getCell(c).value; if (x && x.richText) x = x.richText.map(a => a.text).join(''); if (x && x.result !== undefined) x = x.result; if (x && x.text) x = x.text; return x == null ? '' : String(x).trim(); };
  const rows = [], owners = {};
  t.eachRow((r, i) => {
    if (i === 1) return; const item = txt(r, 1).replace(/\s*\n\s*/g, ' '); if (!item) return;
    const status = /^completed/i.test(txt(r, 4)) ? 'Completed' : 'Pending';
    const pr = ['High', 'Medium', 'Low'].find(p => p.toLowerCase() === txt(r, 3).toLowerCase()) || null;
    const owner = txt(r, 2) || null; if (owner && status !== 'Completed') owners[owner] = (owners[owner] || 0) + 1;
    rows.push([item, owner, pr, status, 'Legacy', null, null, null, txt(r, 5) || null, txt(r, 6) || null]);
  });
  const own = Object.keys(owners).sort((a, b) => owners[b] - owners[a]).slice(0, 5);
  const out = path.join(__dirname, 'output'); fs.mkdirSync(out, { recursive: true });
  const cfg = path.join(out, '.cfg-monster.json');
  fs.writeFileSync(cfg, JSON.stringify({ client: 'Monster Energy', csm: 'Mira Seagram', rows, owners: own }));
  execFileSync(process.execPath, [path.join(__dirname, 'build-template.js'), path.join(out, 'Monster - Communication Log.xlsx'), path.join(__dirname, 'assets', 'kensington-logo-cream.png'), cfg], { stdio: 'inherit' });
  fs.unlinkSync(cfg); console.log(rows.length, 'rows; open owners', owners);
})();
