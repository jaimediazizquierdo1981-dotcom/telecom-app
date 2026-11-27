const ExcelJS = require('exceljs');
const XLSX = require('xlsx');
const { COLUMNS, NUMERIC, DATES, PENDIENTES, cidNum } = require('./columns');

const iso = v => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'number') return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const m = String(v).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = new Date(v);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
};
const val = c => {
  let v = c && c.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('result' in v) v = v.result;               // fórmula -> valor calculado
    else if (v.richText) v = v.richText.map(t => t.text).join('');
    else if ('text' in v) v = v.text;
    else if (v.error) v = null;
  }
  return v === undefined ? null : v;
};
const num = v => {
  if (v === null || v === '' || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Archivo de Claro (EMITIDOS): una línea por servicio.
 *  Se lee con SheetJS porque Claro genera el xlsx con XML prefijado (x:workbook) que ExcelJS no abre. */
async function parseClaro(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  for (const name of wb.SheetNames) {
    const data = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null });
    const hdr = data.findIndex(r => {
      const n = r.map(v => String(v ?? '').trim().toUpperCase());
      return n.includes('CIRCUITO') && n.some(x => x.startsWith('MONTO SIN IGV'));
    });
    if (hdr < 0) continue;
    const map = {};
    data[hdr].forEach((v, j) => { const k = String(v ?? '').trim().toUpperCase(); if (k && !(k in map)) map[k] = j; });
    const g = (row, ...ks) => { for (const k of ks) if (k in map && row[map[k]] !== null && row[map[k]] !== '') return row[map[k]]; return null; };
    const lines = [];
    for (let i = hdr + 1; i < data.length; i++) {
      const row = data[i];
      const circuito = g(row, 'CIRCUITO');
      const monto = num(g(row, 'MONTO SIN IGV'));
      if (!circuito || monto === null) continue;
      lines.push({
        linea: i + 1, razon: g(row, 'RAZÓN SOCIAL', 'RAZON SOCIAL'), factura: String(g(row, 'FACTURA') || '').trim(),
        emision: iso(g(row, 'FECHA DE EMISIÓN', 'FECHA DE EMISION')), vencimiento: iso(g(row, 'FECHA DE VENCIMIENTO')),
        sucursal: g(row, 'SUCURSAL'), circuito: String(circuito), descripcion: String(g(row, 'DESCRIPCION SERVICIO') || '').trim(),
        desde: iso(g(row, 'DESDE')), hasta: iso(g(row, 'HASTA')), moneda: g(row, 'MONEDA'), monto,
      });
    }
    const malas = lines.filter(l => !l.emision || !cidNum(l.circuito));
    if (malas.length) throw new Error(`Hay ${malas.length} líneas sin fecha de emisión o sin número de circuito (ej. fila ${malas[0].linea})`);
    return lines;
  }
  throw new Error('No encontré una hoja con las columnas CIRCUITO y MONTO SIN IGV (formato EMITIDOS de Claro)');
}

/** Hoja DATA TELECOM del maestro (encabezados en fila 2, datos desde fila 3) */
async function readMaster(src) {
  const wb = new ExcelJS.Workbook();
  if (Buffer.isBuffer(src)) await wb.xlsx.load(src); else await wb.xlsx.readFile(src);
  const ws = wb.getWorksheet('DATA TELECOM');
  if (!ws) throw new Error('El archivo no tiene la hoja DATA TELECOM');
  const rows = [];
  for (let i = 3; i <= ws.rowCount; i++) {
    const row = ws.getRow(i);
    const r = { orden: i };
    let any = false;
    for (const [col, f] of COLUMNS) {
      let v = val(row.getCell(col));
      if (v !== null && v !== '') any = true;
      if (DATES.has(f)) v = iso(v);
      else if (NUMERIC.has(f)) v = num(v);
      else v = v === null || v === '' ? null : String(v).trim();
      r[f] = v;
    }
    if (!any) continue;
    r.cid_num = cidNum(r.cid);
    r.origen = 'historico';
    rows.push(r);
  }
  return rows;
}

const FILL = c => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: c } });
const AMARILLO = FILL('FFFFF2CC'), NARANJA = FILL('FFF8CBAD'), ROJO = FILL('FFFF7C80'), AZUL = FILL('FF1F4E78');

/** Exporta filas en formato DATA TELECOM, con los colores de la carga */
async function exportar(rows, { titulo = 'DATA TELECOM', noVinieron = null } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(titulo.slice(0, 31));
  ws.getRow(2).values = COLUMNS.map(c => c[2]).reduce((a, h, i) => { a[i + 1] = h; return a; }, []);
  ws.getRow(2).eachCell(c => { c.fill = AZUL; c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; });
  rows.forEach((r, k) => {
    const row = ws.getRow(k + 3);
    const cambiados = new Set(r.campos_cambiados || []);
    COLUMNS.forEach(([col, f], j) => {
      const cell = row.getCell(j + 1);
      let v = r[f];
      if (DATES.has(f) && v) { v = new Date(v + 'T00:00:00Z'); cell.numFmt = 'dd/mm/yyyy'; }
      if (f === 'cid' && v && /^\d+$/.test(v)) v = Number(v);
      if (f === 'unidad' && v && /^\d+$/.test(v)) v = Number(v);
      cell.value = v ?? null;
      if (r.origen === 'nuevo') cell.fill = NARANJA;
      if (cambiados.has(f)) cell.fill = AMARILLO;
      if (r.origen !== 'historico' && PENDIENTES.includes(f) && !v) cell.fill = ROJO;
    });
  });
  ws.views = [{ state: 'frozen', ySplit: 2 }];
  ws.autoFilter = { from: 'A2', to: `AC${rows.length + 2}` };
  [6, 34, 10, 12, 8, 8, 8, 8, 10, 10, 11, 10, 40, 12, 30, 12, 14, 10, 8, 8, 34, 10, 40, 8, 26, 12, 12, 10, 12]
    .forEach((w, i) => (ws.getColumn(i + 1).width = w));
  if (noVinieron && noVinieron.length) {
    const s = wb.addWorksheet('No vinieron');
    s.addRow(['Mes de la carga', 'Fila consolidado', 'Local', 'CID', 'Razón Social', 'CECO', 'Tipo de Servicio', 'Recibo mes previo', 'Costo Soles mes previo']);
    s.getRow(1).eachCell(c => { c.fill = AZUL; c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; });
    noVinieron.forEach(n => s.addRow([n.mes, n.orden >= 1e9 ? 'esta carga' : n.orden, n.local, n.cid, n.razon_social, n.ceco, n.tipo_servicio, n.recibo, n.costo_soles]));
    [14, 14, 34, 12, 30, 12, 40, 20, 14].forEach((w, i) => (s.getColumn(i + 1).width = w));
  }
  return wb.xlsx.writeBuffer();
}

module.exports = { parseClaro, readMaster, exportar };
