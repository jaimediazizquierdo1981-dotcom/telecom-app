require('dotenv').config();
const path = require('path');
const express = require('express');
const multer = require('multer');
const { pool, query } = require('./db');
const { FIELDS } = require('./columns');
const { parseClaro, exportar, readMaster } = require('./excel');
const { procesarClaro } = require('./engine');
const auth = require('./auth');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
app.use(express.json());

app.get('/health', (_, res) => res.send('ok'));
app.use(auth.proteger());
app.use(auth.rutas());
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

const META = ['cid_num', 'origen', 'campos_cambiados', 'fila_plantilla', 'linea_archivo'];
const INSERT_COLS = ['orden', 'carga_id', ...FIELDS, ...META];
const EDITABLES = new Set(['local', 'subcuenta', 'ceco', 'tipo', 'status', 'unidad', 'razon_social', 'nombre_tienda', 'observacion', 'servicio', 'estado']);
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(400).json({ error: e.message }); });

async function insertRows(client, rows) {
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400), params = [];
    const values = chunk.map(r => '(' + INSERT_COLS.map(c => { params.push(r[c] ?? (c === 'campos_cambiados' ? [] : null)); return '$' + params.length; }).join(',') + ')');
    await client.query(`INSERT INTO data_telecom (${INSERT_COLS.join(',')}) VALUES ${values.join(',')}`, params);
  }
}

app.get('/api/resumen', wrap(async (req, res) => {
  const { rows } = await query(`SELECT count(*)::int filas, max(orden)::int ultima_fila,
      count(*) FILTER (WHERE carga_id IS NULL)::int historico,
      (SELECT count(*)::int FROM cargas WHERE estado='preliminar') preliminares FROM data_telecom d
      WHERE carga_id IS NULL OR carga_id IN (SELECT id FROM cargas WHERE estado='confirmada')`);
  res.json(rows[0]);
}));

// Migración única del histórico desde el maestro Excel (hoja DATA TELECOM)
app.post('/api/historico', auth.soloAdmin, upload.single('archivo'), wrap(async (req, res) => {
  if (!req.file) throw new Error('Adjunta el maestro Excel');
  const { rows: [{ n }] } = await query('SELECT count(*)::int n FROM data_telecom');
  if (n && req.body.reemplazar !== 'si') throw new Error(`Ya hay ${n} filas cargadas. Marca "reemplazar" para volver a cargar el histórico (borra también las cargas).`);
  const rows = await readMaster(req.file.buffer);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('TRUNCATE data_telecom, cargas RESTART IDENTITY');
    await insertRows(client, rows.map(r => ({ ...r, carga_id: null })));
    await client.query('COMMIT');
    const ops = {};
    rows.forEach(r => { const o = String(r.proveedor || '').trim(); if (o) { const k = o[0].toUpperCase() + o.slice(1).toLowerCase(); ops[k] = (ops[k] || 0) + 1; } });
    res.locals.audit = { archivo: req.file.originalname, operador: Object.entries(ops).sort((a, b) => b[1] - a[1]).map(e => e[0]).join(', '),
      filas: rows.length, total: Math.round(rows.reduce((a, r) => a + Number(r.costo_soles || 0), 0) * 100) / 100 };
    res.json({ filas: rows.length, ultima_fila: rows[rows.length - 1].orden });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// Volumen cargado: histórico (migración del maestro) vs cargas incrementales (confirmadas y preliminares)
app.get('/graficos', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'graficos.html')));
app.get('/api/graficos', wrap(async (req, res) => {
  const porMes = await query(`SELECT to_char(d.mes,'YYYY-MM') AS mes,
      CASE WHEN d.carga_id IS NULL THEN 'historico' WHEN c.estado='confirmada' THEN 'incremental' ELSE 'preliminar' END AS tipo,
      count(*)::int AS filas, round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM data_telecom d LEFT JOIN cargas c ON c.id=d.carga_id GROUP BY 1,2 ORDER BY 1`);
  const porProveedor = await query(`SELECT coalesce(nullif(initcap(lower(trim(d.proveedor))),''),'(sin proveedor)') AS proveedor,
      CASE WHEN d.carga_id IS NULL THEN 'historico' WHEN c.estado='confirmada' THEN 'incremental' ELSE 'preliminar' END AS tipo,
      count(*)::int AS filas, round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM data_telecom d LEFT JOIN cargas c ON c.id=d.carga_id GROUP BY 1,2`);
  const cargas = await query(`SELECT c.id, c.proveedor, c.archivo, c.estado, c.creado_en, c.creado_por, count(d.id)::int AS filas,
      round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM cargas c LEFT JOIN data_telecom d ON d.carga_id=c.id GROUP BY c.id ORDER BY c.creado_en`);
  res.json({ por_mes: porMes.rows, por_proveedor: porProveedor.rows, cargas: cargas.rows });
}));

app.get('/api/cargas', wrap(async (req, res) => {
  const { rows } = await query(`SELECT c.id, c.proveedor, c.archivo, c.estado, c.lineas, c.total_archivo, c.creado_por, c.creado_en, c.confirmado_en,
      count(d.id)::int filas, min(d.orden)::int desde, max(d.orden)::int hasta,
      count(d.id) FILTER (WHERE d.origen <> 'historico' AND (d.ceco IS NULL OR d.subcuenta IS NULL OR d.tipo IS NULL OR d.status IS NULL))::int pendientes
    FROM cargas c LEFT JOIN data_telecom d ON d.carga_id = c.id GROUP BY c.id ORDER BY c.id DESC`);
  res.json(rows);
}));

app.post('/api/cargas', upload.single('archivo'), wrap(async (req, res) => {
  if (!req.file) throw new Error('Adjunta el archivo del proveedor');
  const proveedor = req.body.proveedor || 'Claro';
  if (proveedor !== 'Claro') throw new Error('Por ahora solo está habilitado el formato de Claro');
  const pend = await query(`SELECT id FROM cargas WHERE estado='preliminar'`);
  if (pend.rowCount) throw new Error(`Ya hay una carga preliminar (#${pend.rows[0].id}). Confírmala o descártala antes de subir otra.`);

  const lines = await parseClaro(req.file.buffer);
  if (!lines.length) throw new Error('El archivo no trae líneas');
  const hist = await query(`SELECT * FROM data_telecom WHERE proveedor ILIKE 'claro'
      AND (carga_id IS NULL OR carga_id IN (SELECT id FROM cargas WHERE estado='confirmada'))`);
  const { rows, resumen } = procesarClaro(lines, hist.rows);
  if (rows.length !== lines.length) throw new Error(`Control: ${lines.length} líneas generaron ${rows.length} filas`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await client.query(`INSERT INTO cargas (proveedor, archivo, lineas, total_archivo, resumen, creado_por)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [proveedor, req.file.originalname, lines.length, resumen.total_archivo, resumen, req.quien?.usuario || null]);
    const id = c.rows[0].id;
    const { rows: [{ m }] } = await client.query('SELECT coalesce(max(orden),2)::int m FROM data_telecom');
    rows.forEach((r, i) => { r.orden = m + 1 + i; r.carga_id = id; });
    await insertRows(client, rows);
    await client.query('COMMIT');
    res.locals.audit = { archivo: req.file.originalname, operador: proveedor, filas: rows.length, total: resumen.total_archivo, carga_id: id, rango: `${m + 1}-${m + rows.length}` };
    res.json({ id, resumen: { ...resumen, desde: m + 1, hasta: m + rows.length } });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

app.get('/api/cargas/:id', wrap(async (req, res) => {
  const c = await query('SELECT * FROM cargas WHERE id=$1', [req.params.id]);
  if (!c.rowCount) return res.status(404).json({ error: 'No existe la carga' });
  const r = await query('SELECT * FROM data_telecom WHERE carga_id=$1 ORDER BY orden', [req.params.id]);
  res.json({ carga: c.rows[0], filas: r.rows });
}));

async function datosCarga(id) {
  const c = (await query(`SELECT c.id, c.archivo, c.proveedor, count(d.id)::int filas, round(sum(coalesce(d.costo_soles,0)),2)::float total,
      min(d.orden)::int desde, max(d.orden)::int hasta FROM cargas c LEFT JOIN data_telecom d ON d.carga_id=c.id WHERE c.id=$1 GROUP BY c.id`, [id])).rows[0];
  return c ? { archivo: c.archivo, operador: c.proveedor, filas: c.filas, total: c.total, carga_id: c.id, rango: `${c.desde}-${c.hasta}` } : { carga_id: Number(id) };
}

app.patch('/api/filas/:id', wrap(async (req, res) => {
  const { campo, valor } = req.body;
  if (!EDITABLES.has(campo)) throw new Error('Ese campo no se edita desde aquí');
  const r = await query(`UPDATE data_telecom d SET ${campo}=$1 FROM cargas c
      WHERE d.id=$2 AND c.id=d.carga_id AND c.estado='preliminar' RETURNING d.*`, [valor === '' ? null : valor, req.params.id]);
  if (!r.rowCount) throw new Error('Solo se pueden editar filas de una carga preliminar');
  const f = r.rows[0];
  res.locals.audit = { ...(await datosCarga(f.carga_id)), filas: undefined, total: undefined, nota: `Fila ${f.orden} · CID ${f.cid} · ${campo} = ${valor === '' ? '(vacío)' : valor}` };
  res.json(f);
}));

// Completa un campo en todas las filas de la carga con el mismo CID (útil para circuitos nuevos con varias líneas)
app.post('/api/cargas/:id/completar-cid', wrap(async (req, res) => {
  const { cid_num, campos } = req.body;
  const sets = Object.keys(campos || {}).filter(k => EDITABLES.has(k));
  if (!sets.length) throw new Error('Sin campos para completar');
  const params = sets.map(k => (campos[k] === '' ? null : campos[k]));
  const r = await query(`UPDATE data_telecom d SET ${sets.map((k, i) => `${k}=$${i + 1}`).join(',')} FROM cargas c
      WHERE d.carga_id=$${sets.length + 1} AND d.cid_num=$${sets.length + 2} AND c.id=d.carga_id AND c.estado='preliminar'`,
  [...params, req.params.id, cid_num]);
  res.locals.audit = { ...(await datosCarga(req.params.id)), filas: undefined, total: undefined,
    nota: `CID ${cid_num}: ${r.rowCount} filas · ${sets.map(k => `${k} = ${campos[k] || '(vacío)'}`).join(', ')}` };
  res.json({ actualizadas: r.rowCount });
}));

app.post('/api/cargas/:id/confirmar', wrap(async (req, res) => {
  res.locals.audit = await datosCarga(req.params.id);
  const r = await query(`UPDATE cargas SET estado='confirmada', confirmado_en=now() WHERE id=$1 AND estado='preliminar' RETURNING id`, [req.params.id]);
  if (!r.rowCount) throw new Error('La carga no está en estado preliminar');
  res.json({ ok: true });
}));

app.delete('/api/cargas/:id', wrap(async (req, res) => {
  res.locals.audit = await datosCarga(req.params.id);
  const r = await query(`DELETE FROM cargas WHERE id=$1 AND estado='preliminar' RETURNING id`, [req.params.id]);
  if (!r.rowCount) throw new Error('Solo se pueden descartar cargas preliminares');
  res.json({ ok: true });
}));

const sendXlsx = (res, buf, name) => {
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(Buffer.from(buf));
};

app.get('/api/cargas/:id/excel', wrap(async (req, res) => {
  const c = await query('SELECT * FROM cargas WHERE id=$1', [req.params.id]);
  if (!c.rowCount) return res.status(404).json({ error: 'No existe la carga' });
  const r = await query('SELECT * FROM data_telecom WHERE carga_id=$1 ORDER BY orden', [req.params.id]);
  res.locals.audit = await datosCarga(req.params.id);
  const noV = Object.entries(c.rows[0].resumen.meses || {}).flatMap(([m, s]) => (s.no_vinieron || []).map(n => ({ ...n, mes: m })));
  sendXlsx(res, await exportar(r.rows, { noVinieron: noV }), `Carga_${req.params.id}_${c.rows[0].proveedor}_${c.rows[0].estado}.xlsx`);
}));

app.get('/api/consolidado/excel', wrap(async (req, res) => {
  const r = await query(`SELECT * FROM data_telecom WHERE carga_id IS NULL
      OR carga_id IN (SELECT id FROM cargas WHERE estado='confirmada') ORDER BY orden`);
  res.locals.audit = { archivo: `DATA_TELECOM_${new Date().toISOString().slice(0, 10)}.xlsx`, operador: 'Todos', filas: r.rows.length,
    total: Math.round(r.rows.reduce((a, x) => a + Number(x.costo_soles || 0), 0) * 100) / 100 };
  sendXlsx(res, await exportar(r.rows), `DATA_TELECOM_${new Date().toISOString().slice(0, 10)}.xlsx`);
}));

const port = process.env.PORT || 3000;
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Error interno' }); });
if (require.main === module) auth.refrescarHayUsuarios().catch(() => {}).finally(() => app.listen(port, () => console.log(`DATA TELECOM escuchando en :${port}`)));
module.exports = app;
