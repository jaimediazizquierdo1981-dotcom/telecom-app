require('dotenv').config();
const path = require('path');
const express = require('express');
const multer = require('multer');
const { pool, query } = require('./db');
const { FIELDS } = require('./columns');
const { parseFacturas, exportar, readMaster, plantilla } = require('./excel');
const { procesarFacturas } = require('./engine');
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
// Cada mes es un maestro independiente: su base vigente + sus cargas procesadas = consolidado del mes
const activas = ph => `(SELECT id FROM cargas WHERE estado IN ('vigente','procesado') AND periodo = ${ph})`;
const mesHoy = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 7);
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(400).json({ error: e.message }); });

async function insertRows(client, rows) {
  for (let i = 0; i < rows.length; i += 400) {
    const chunk = rows.slice(i, i + 400), params = [];
    const values = chunk.map(r => '(' + INSERT_COLS.map(c => { params.push(r[c] ?? (c === 'campos_cambiados' ? [] : null)); return '$' + params.length; }).join(',') + ')');
    await client.query(`INSERT INTO data_telecom (${INSERT_COLS.join(',')}) VALUES ${values.join(',')}`, params);
  }
}

app.get('/api/resumen', wrap(async (req, res) => {
  const mes = mesValido(req.query.mes) ? req.query.mes : mesHoy();
  const { rows } = await query(`SELECT count(*)::int filas, max(orden)::int ultima_fila,
      count(*) FILTER (WHERE carga_id IN (SELECT id FROM cargas WHERE tipo='historico'))::int historico,
      (SELECT count(*)::int FROM cargas WHERE estado='preliminar' AND periodo=$1) preliminares,
      (SELECT count(*)::int FROM cargas WHERE tipo='historico' AND periodo=$1) versiones FROM data_telecom d
      WHERE carga_id IN ${activas('$1')}`, [mes]);
  res.json(rows[0]);
}));

// Histórico: cada subida del maestro es una nueva versión. La versión anterior y las cargas incrementales procesadas
// sobre ella quedan como "reemplazado" (se guardan para consulta y descarga) y la nueva pasa a ser la base vigente.
app.post('/api/historico', auth.soloAdmin, upload.single('archivo'), wrap(async (req, res) => {
  if (!req.file) throw new Error('Adjunta el maestro Excel');
  const mesH = mesValido(req.body.mes) ? req.body.mes : mesHoy();
  const pend = await query(`SELECT id FROM cargas WHERE estado='preliminar' AND periodo=$1`, [mesH]);
  if (pend.rowCount) throw new Error(`Hay una carga preliminar (#${pend.rows[0].id}) en este mes. Procésala o descártala antes de subir una nueva versión del maestro.`);
  const rows = await readMaster(req.file.buffer);
  if (!rows.length) throw new Error('La hoja DATA TELECOM no trae filas');
  const total = Math.round(rows.reduce((a, r) => a + Number(r.costo_soles || 0), 0) * 100) / 100;
  const ops = {};
  rows.forEach(r => { const o = String(r.proveedor || '').trim(); if (o) { const k = o[0].toUpperCase() + o.slice(1).toLowerCase(); ops[k] = (ops[k] || 0) + 1; } });
  const operador = Object.entries(ops).sort((a, b) => b[1] - a[1]).map(e => e[0]).join(', ');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prev = await client.query(`UPDATE cargas SET estado='reemplazado', reemplazado_en=now() WHERE estado IN ('vigente','procesado') AND periodo=$1 RETURNING id, tipo`, [mesH]);
    const c = await client.query(`INSERT INTO cargas (tipo, proveedor, archivo, estado, lineas, total_archivo, resumen, creado_por, confirmado_en, periodo, origen)
        VALUES ('historico','Varios',$1,'vigente',$2,$3,$4,$5,now(),$6,'excel') RETURNING id`,
      [req.file.originalname, rows.length, total, { operadores: ops, reemplazo: prev.rows.map(r => r.id) }, req.quien?.usuario || null, mesH]);
    await insertRows(client, rows.map(r => ({ ...r, carga_id: c.rows[0].id })));
    await client.query('COMMIT');
    res.locals.audit = { archivo: req.file.originalname, operador, filas: rows.length, total, carga_id: c.rows[0].id,
      nota: `Versión #${c.rows[0].id} vigente${prev.rowCount ? ` · reemplaza a ${prev.rows.map(r => '#' + r.id).join(', ')}` : ''}` };
    res.json({ id: c.rows[0].id, filas: rows.length, ultima_fila: rows[rows.length - 1].orden, reemplazadas: prev.rowCount });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));


// ---------- Mes de trabajo
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Setiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const nombreMes = m => `${MESES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const mesValido = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
async function estadoMes(mes) {
  const cierre = (await query(`SELECT c.id, c.confirmado_en, c.lineas FROM cargas c WHERE c.tipo='historico' AND c.origen='cierre' AND c.periodo=$1 ORDER BY id DESC LIMIT 1`, [mes])).rows[0];
  const { rows: [x] } = await query(`SELECT (SELECT min(periodo) FROM cargas WHERE tipo='incremental' AND estado IN ('preliminar','procesado')) abierto,
      (SELECT max(periodo) FROM cargas WHERE tipo='historico' AND origen='cierre') ultimo_cerrado`);
  // todos los meses admiten cargas y cambios (también los ya cerrados); "cerrado" solo indica que tiene un cierre
  const pend = (await query(`SELECT count(*)::int n FROM cargas WHERE tipo='incremental' AND estado='procesado' AND periodo=$1`, [mes])).rows[0].n;
  const estado = cierre ? 'cerrado' : 'abierto';
  return { mes, nombre: nombreMes(mes), estado, abierto: x.abierto, abierto_nombre: x.abierto ? nombreMes(x.abierto) : null,
    ultimo_cerrado: x.ultimo_cerrado, procesadas_sin_cerrar: pend, cierre: cierre ? { id: cierre.id, fecha: cierre.confirmado_en, filas: cierre.lineas } : null };
}

app.get('/api/periodo', wrap(async (req, res) => {
  let mes = req.query.mes;
  if (!mesValido(mes)) {   // por defecto: el mes abierto, o el siguiente al último cerrado, o el mes actual
    const e = await estadoMes('0000-01');
    if (e.abierto) mes = e.abierto;
    else if (e.ultimo_cerrado) { const [y, m] = e.ultimo_cerrado.split('-').map(Number); mes = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; }
    else mes = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 7);
  }
  const e = await estadoMes(mes);
  const base = (await query(`SELECT c.id, c.archivo, count(d.id)::int filas, round(sum(coalesce(d.costo_soles,0)),2)::float soles
      FROM cargas c LEFT JOIN data_telecom d ON d.carga_id=c.id WHERE c.tipo='historico' AND c.estado='vigente' AND c.periodo=$1 GROUP BY c.id LIMIT 1`, [mes])).rows[0] || null;
  const inc = (await query(`SELECT c.estado, count(d.id)::int filas, round(sum(coalesce(d.costo_soles,0)),2)::float soles, count(DISTINCT c.id)::int cargas
      FROM cargas c LEFT JOIN data_telecom d ON d.carga_id=c.id WHERE c.tipo='incremental' AND c.periodo=$1 GROUP BY c.estado`, [mes])).rows;
  const por = Object.fromEntries(inc.map(r => [r.estado, r]));
  res.json({ ...e, base, procesado: por.procesado || null, preliminar: por.preliminar || null, cerrado: por.cerrado || null });
}));

// Volumen cargado: histórico (migración del maestro) vs cargas incrementales (confirmadas y preliminares)
app.get('/graficos', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'graficos.html')));
app.get('/api/graficos', wrap(async (req, res) => {
  const mes = mesValido(req.query.mes) ? req.query.mes : mesHoy();
  const porMes = await query(`SELECT to_char(d.mes,'YYYY-MM') AS mes,
      CASE WHEN c.tipo='historico' THEN 'historico' WHEN c.estado='procesado' THEN 'incremental' ELSE 'preliminar' END AS tipo,
      count(*)::int AS filas, round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM data_telecom d JOIN cargas c ON c.id=d.carga_id WHERE c.estado NOT IN ('reemplazado','cerrado') AND c.periodo=$1 GROUP BY 1,2 ORDER BY 1`, [mes]);
  const porProveedor = await query(`SELECT coalesce(nullif(initcap(lower(trim(d.proveedor))),''),'(sin proveedor)') AS proveedor,
      CASE WHEN c.tipo='historico' THEN 'historico' WHEN c.estado='procesado' THEN 'incremental' ELSE 'preliminar' END AS tipo,
      count(*)::int AS filas, round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM data_telecom d JOIN cargas c ON c.id=d.carga_id WHERE c.estado NOT IN ('reemplazado','cerrado') AND c.periodo=$1 GROUP BY 1,2`, [mes]);
  const cargas = await query(`SELECT c.id, c.tipo, c.periodo, c.origen, c.proveedor, c.archivo, c.estado, c.creado_en, c.creado_por, count(d.id)::int AS filas,
      round(sum(coalesce(d.costo_soles,0)),2)::float AS soles
    FROM cargas c LEFT JOIN data_telecom d ON d.carga_id=c.id WHERE c.periodo=$1 GROUP BY c.id ORDER BY c.creado_en`, [mes]);
  res.json({ mes, por_mes: porMes.rows, por_proveedor: porProveedor.rows, cargas: cargas.rows });
}));

app.get('/api/cargas', wrap(async (req, res) => {
  const { rows } = await query(`SELECT c.id, c.tipo, c.reemplazado_en, c.periodo, c.origen, c.cerrado_en, c.proveedor, c.archivo, c.estado, c.lineas,
      CASE WHEN c.tipo='historico' THEN (SELECT json_agg(o ORDER BY o.filas DESC) FROM (
        SELECT coalesce(nullif(initcap(lower(trim(x.proveedor))),''),'(sin operador)') AS op, count(*)::int filas, round(sum(coalesce(x.costo_soles,0)),2)::float soles
        FROM data_telecom x WHERE x.carga_id=c.id GROUP BY 1) o) END AS operadores,
      CASE WHEN c.tipo='historico' AND c.estado='vigente' THEN (SELECT json_agg(o ORDER BY o.filas DESC) FROM (
        SELECT coalesce(nullif(initcap(lower(trim(x.proveedor))),''),'(sin operador)') AS op, count(*)::int filas, round(sum(coalesce(x.costo_soles,0)),2)::float soles,
          string_agg(DISTINCT y.periodo, ',') AS meses
        FROM data_telecom x JOIN cargas y ON y.id=x.carga_id WHERE y.tipo='incremental' AND y.estado='procesado' AND y.periodo=c.periodo GROUP BY 1) o) END AS incrementos, c.total_archivo, c.creado_por, c.creado_en, c.confirmado_en,
      count(d.id)::int filas, min(d.orden)::int desde, max(d.orden)::int hasta,
      count(d.id) FILTER (WHERE c.tipo = 'incremental' AND c.estado IN ('preliminar','procesado') AND (d.ceco IS NULL OR d.subcuenta IS NULL OR d.tipo IS NULL OR d.status IS NULL))::int pendientes
    FROM cargas c LEFT JOIN data_telecom d ON d.carga_id = c.id
    WHERE $1::text IS NULL OR c.periodo = $1
    GROUP BY c.id ORDER BY c.id DESC`, [mesValido(req.query.mes) ? req.query.mes : null]);
  res.json(rows);
}));

app.post('/api/cargas', upload.single('archivo'), wrap(async (req, res) => {
  if (!req.file) throw new Error('Adjunta el archivo del proveedor');
  const proveedor = String(req.body.proveedor || '').trim();
  if (!proveedor) throw new Error('Indica el operador del archivo');
  const mes = req.body.mes;
  if (!mesValido(mes)) throw new Error('Selecciona el mes de trabajo');
  const base = await query(`SELECT id FROM cargas WHERE tipo='historico' AND estado='vigente' AND periodo=$1`, [mes]);
  if (!base.rowCount) throw new Error(`${nombreMes(mes)} todavía no tiene maestro. Súbelo primero en "Bases históricas".`);
  const lines = await parseFacturas(req.file.buffer);
  if (!lines.length) throw new Error('El archivo no trae líneas');
  // histórico del mismo operador dentro del maestro del mes (base vigente + cargas procesadas del mes)
  const hist = await query(`SELECT * FROM data_telecom WHERE lower(trim(proveedor)) = lower($1) AND carga_id IN ${activas('$2')}`, [proveedor, mes]);
  const { rows, resumen } = procesarFacturas(lines, hist.rows, proveedor);
  if (rows.length !== lines.length) throw new Error(`Control: ${lines.length} líneas generaron ${rows.length} filas`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await client.query(`INSERT INTO cargas (proveedor, archivo, lineas, total_archivo, resumen, creado_por, periodo)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [proveedor, req.file.originalname, lines.length, resumen.total_archivo, resumen, req.quien?.usuario || null, mes]);
    const id = c.rows[0].id;
    // numeración provisional (al procesar se renumera a continuación del consolidado)
    const { rows: [{ m }] } = await client.query(`SELECT coalesce(max(orden),2)::int m FROM data_telecom WHERE carga_id IN (SELECT id FROM cargas WHERE estado IN ('vigente','procesado','preliminar') AND periodo=$1)`, [mes]);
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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(`UPDATE cargas SET estado='procesado', confirmado_en=now() WHERE id=$1 AND estado='preliminar' RETURNING id`, [req.params.id]);
    if (!r.rowCount) throw new Error('La carga no está en estado preliminar');
    // las filas pasan al final del consolidado, en el orden en que se procesan las cargas
    await client.query(`WITH m AS (SELECT coalesce(max(orden),2) m FROM data_telecom WHERE carga_id IN ${activas('(SELECT periodo FROM cargas WHERE id=$1)')} AND carga_id <> $1),
        n AS (SELECT id, row_number() OVER (ORDER BY orden, id) rn FROM data_telecom WHERE carga_id=$1)
      UPDATE data_telecom d SET orden = m.m + n.rn FROM m, n WHERE d.id = n.id`, [req.params.id]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  res.locals.audit = await datosCarga(req.params.id);
  res.json({ ok: true });
}));

// Cerrar periodo: congela el consolidado vigente (histórico vigente + cargas procesadas) como una nueva versión histórica.
app.post('/api/periodo/cerrar', auth.soloAdmin, wrap(async (req, res) => {
  const mes = req.body.mes;
  if (!mesValido(mes)) throw new Error('Selecciona el mes a cerrar');
  const em = await estadoMes(mes);
  if (em.estado === 'cerrado' && !em.procesadas_sin_cerrar) throw new Error(`${em.nombre} ya está cerrado y no tiene cargas nuevas procesadas.`);
  const periodo = em.nombre;
  const pend = await query(`SELECT id, proveedor FROM cargas WHERE estado='preliminar' AND periodo=$1`, [mes]);
  if (pend.rowCount) throw new Error(`Hay ${pend.rowCount} carga(s) preliminar(es) (${pend.rows.map(r => '#' + r.id + ' ' + r.proveedor).join(', ')}). Procésalas o descártalas antes de cerrar el periodo.`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const act = (await client.query(`SELECT id, tipo FROM cargas WHERE estado IN ('vigente','procesado') AND periodo=$1`, [mes])).rows;
    if (!act.length) throw new Error(`${periodo} no tiene maestro para cerrar`);
    const tot = (await client.query(`SELECT count(*)::int filas, coalesce(round(sum(coalesce(costo_soles,0)),2),0)::float total FROM data_telecom WHERE carga_id IN ${activas('$1')}`, [mes])).rows[0];
    const c = await client.query(`INSERT INTO cargas (tipo, proveedor, archivo, estado, lineas, total_archivo, resumen, creado_por, confirmado_en, periodo, origen)
        VALUES ('historico','Varios',$1,'vigente',$2,$3,$4,$5,now(),$6,'cierre') RETURNING id`,
      [`Cierre ${periodo}`, tot.filas, tot.total, { incluye: act.map(a => a.id), periodo }, req.quien?.usuario || null, mes]);
    const id = c.rows[0].id;
    const cols = ['n', 'local', 'subcuenta', 'cid', 'cid_num', 'telefono', 'pct1', 'pct', 'diferencia', 'servicio', 'proveedor', 'mes', 'estado', 'observacion',
      'estado_factura', 'razon_social', 'ceco', 'tipo', 'status', 'unidad', 'refacturacion', 'nombre_tienda', 'gasto', 'tipo_servicio', 'bw', 'recibo',
      'fecha_emision', 'fecha_vencimiento', 'costo_dolar', 'costo_soles'].join(',');
    await client.query(`INSERT INTO data_telecom (orden, carga_id, ${cols}, origen, campos_cambiados)
      SELECT orden, $1, ${cols}, 'historico', '{}' FROM data_telecom WHERE carga_id IN (SELECT id FROM cargas WHERE estado IN ('vigente','procesado') AND periodo=$2 AND id <> $1)`, [id, mes]);
    await client.query(`UPDATE cargas SET estado = CASE WHEN tipo='historico' THEN 'reemplazado' ELSE 'cerrado' END, reemplazado_en=now(), cerrado_en=$1
      WHERE estado IN ('vigente','procesado') AND periodo=$2 AND id <> $1`, [id, mes]);
    await client.query('COMMIT');
    res.locals.audit = { archivo: `Cierre ${periodo}`, operador: 'Todos', filas: tot.filas, total: tot.total, carga_id: id,
      nota: `Nuevo maestro vigente de ${periodo}: H${id} · incluye ${act.map(a => (a.tipo === 'historico' ? 'H' : '#') + a.id).join(', ')}` };
    res.json({ id, filas: tot.filas, total: tot.total, incluye: act.length });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// Operadores que existen en la base (todas las versiones y cargas), con su escritura más usada
app.get('/api/operadores', wrap(async (req, res) => {
  const r = await query(`SELECT mode() WITHIN GROUP (ORDER BY trim(proveedor)) AS op FROM data_telecom
      WHERE coalesce(trim(proveedor),'') <> '' AND lower(trim(proveedor)) <> 'varios' GROUP BY lower(trim(proveedor)) ORDER BY 1`);
  res.json(r.rows.map(x => x.op));
}));

app.get('/api/plantilla', wrap(async (req, res) => sendXlsx(res, await plantilla(), 'Plantilla_facturas_operador.xlsx')));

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
  const mes = mesValido(req.query.mes) ? req.query.mes : mesHoy();
  const r = await query(`SELECT * FROM data_telecom WHERE carga_id IN ${activas('$1')} ORDER BY orden`, [mes]);
  const nom = `DATA_TELECOM_${mes}.xlsx`;
  res.locals.audit = { archivo: nom, operador: 'Todos', filas: r.rows.length, total: Math.round(r.rows.reduce((a, x) => a + Number(x.costo_soles || 0), 0) * 100) / 100 };
  sendXlsx(res, await exportar(r.rows), nom);
}));

const port = process.env.PORT || 3000;
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Error interno' }); });
if (require.main === module) auth.refrescarHayUsuarios().catch(() => {}).finally(() => app.listen(port, () => console.log(`DATA TELECOM escuchando en :${port}`)));
module.exports = app;
