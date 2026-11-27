// Login, sesión, usuarios, roles y auditoría (réplica del Gestor de Proyectos TyT NGR)
const path = require('path');
const express = require('express');
const { query } = require('./db');
const seg = require('./seguridad');

const PUBLIC = path.join(__dirname, '..', 'public');
const LIBRES = new Set(['/login', '/logout', '/api/auth/login', '/api/auth/captcha', '/favicon.ico', '/favicon.svg', '/favicon.png', '/health', '/comun.css']);
const CAMBIO_LIBRE = new Set(['/cambiar-clave', '/api/auth/cambiar', '/api/yo', '/logout', '/comun.css', '/comun.js']);
const SOLO_LECTURA_OK = new Set(['/api/auth/cambiar', '/api/auth/login']);
const OCULTOS = new Set(['password', 'actual', 'nueva', 'captcha', 'temporal', 'clave']);

const ACCIONES = [
  ['POST', /^\/api\/auth\/login$/, 'Ingreso'],
  ['POST', /^\/api\/auth\/cambiar$/, 'Cambio de contraseña'],
  ['GET', /^\/logout$/, 'Salida'],
  ['POST', /^\/api\/historico$/, 'Cargar histórico (nueva versión)'],
  ['POST', /^\/api\/cargas$/, 'Nueva carga (preliminar)'],
  ['PATCH', /^\/api\/filas\/\d+$/, 'Editar fila de carga'],
  ['POST', /^\/api\/cargas\/\d+\/completar-cid$/, 'Completar datos de un CID'],
  ['POST', /^\/api\/cargas\/\d+\/confirmar$/, 'Procesar carga'],
  ['DELETE', /^\/api\/cargas\/\d+$/, 'Descartar carga'],
  ['POST', /^\/api\/periodo\/cerrar$/, 'Cerrar periodo'],
  ['GET', /^\/api\/consolidado\/excel$/, 'Descargar consolidado'],
  ['GET', /^\/api\/cargas\/\d+\/excel$/, 'Descargar carga'],
  ['POST', /^\/api\/usuarios$/, 'Crear usuario'],
  ['POST', /^\/api\/usuarios\/[^/]+\/reset$/, 'Resetear contraseña de usuario'],
  ['PUT', /^\/api\/usuarios\/[^/]+$/, 'Editar usuario'],
];
const accionDe = (m, ruta) => (ACCIONES.find(([mm, re]) => mm === m && re.test(ruta)) || [])[2] || null;
const limpio = x => Array.isArray(x) ? x.map(limpio) : x && typeof x === 'object'
  ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, OCULTOS.has(k) ? '***' : limpio(v)])) : x;

const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0])
  .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const ponerCookie = (res, nombre, valor, maxAge) => res.cookie(nombre, valor, { maxAge: maxAge * 1000, httpOnly: true, sameSite: 'lax', secure: seg.SEGURA });
const ipDe = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
const espera = ms => new Promise(r => setTimeout(r, ms));

const COLS_U = 'usuario, nombre, area, es_admin, solo_lectura, debe_cambiar, activo, ultimo_ingreso, creado';
let hayUsuarios = false;
const activo = () => Boolean(seg.APP_USER && seg.APP_PASSWORD) || hayUsuarios;
async function refrescarHayUsuarios() {
  hayUsuarios = (await query('SELECT 1 FROM usuarios WHERE activo LIMIT 1')).rowCount > 0;
}

async function quien(req) {
  const u = seg.usuarioSesion(cookies(req).sesion);
  if (!u) return null;
  if (seg.APP_USER && u === seg.APP_USER.toLowerCase())
    return { usuario: u, nombre: u, area: '', es_admin: true, solo_lectura: false, debe_cambiar: false, activo: true, emergencia: true };
  const r = await query(`SELECT ${COLS_U} FROM usuarios WHERE usuario=$1`, [u]);
  return r.rowCount && r.rows[0].activo ? r.rows[0] : null;
}

async function registrar(req, res, accion, q, estado) {
  const extra = res.locals.audit || {};
  const detalle = { ...extra, metodo: req.method, ruta: req.path, ...(req.body && Object.keys(req.body).length ? { cuerpo: limpio(req.body) } : {}),
    ...(req.file ? { archivo: req.file.originalname } : {}) };
  const usuario = q?.usuario || (accion === 'Ingreso' ? String(req.body?.usuario || '').toLowerCase() : null);
  console.log('AUDIT', JSON.stringify({ usuario, accion, estado, ...detalle }));
  await query('INSERT INTO logs (usuario, accion, detalle, ip, estado) VALUES ($1,$2,$3,$4,$5)', [usuario, accion, detalle, ipDe(req), estado]);
}

// ---------- middleware: sesión obligatoria, cambio de clave pendiente, solo lectura, auditoría y cabeceras
function proteger() {
  return async (req, res, next) => {
    try {
      res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-cache, must-revalidate' });
      const ruta = req.path;
      let q = null;
      if (!LIBRES.has(ruta) && activo()) {
        q = await quien(req);
        if (!q) {
          if (ruta.startsWith('/api/')) return res.status(401).json({ error: 'Sesión vencida. Vuelve a ingresar.' });
          res.clearCookie('sesion'); return res.redirect(303, '/login');
        }
        if (q.debe_cambiar && !CAMBIO_LIBRE.has(ruta)) {
          if (ruta.startsWith('/api/')) return res.status(403).json({ error: 'Debes cambiar tu contraseña.' });
          return res.redirect(303, '/cambiar-clave');
        }
        if (q.solo_lectura && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !SOLO_LECTURA_OK.has(ruta))
          return res.status(403).json({ error: 'Tu usuario es de solo lectura: no puede modificar información.' });
        if (ruta !== '/logout') ponerCookie(res, 'sesion', seg.nuevaSesion(q.usuario), seg.DURACION);   // sesión deslizante
      }
      const accion = accionDe(req.method, ruta);
      if (accion === 'Salida') q = q || await quien(req);
      req.quien = q;
      if (accion) res.on('finish', () => registrar(req, res, accion, req.quien || q, res.statusCode).catch(e => console.error('AUDIT error:', e.message)));
      next();
    } catch (e) { next(e); }
  };
}

const soloAdmin = (req, res, next) => (!activo() || req.quien?.es_admin ? next() : res.status(403).json({ error: 'Solo el administrador puede hacer esto.' }));
const soloAdminVista = (req, res, next) => (!activo() || req.quien?.es_admin ? next() : res.redirect(303, '/'));

function rutas() {
  const r = express.Router();
  // los errores de las rutas async van al manejador de errores (no tumban el servidor)
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
    const orig = r[m].bind(r);
    r[m] = (ruta, ...hs) => orig(ruta, ...hs.map(h => (req, res, next) => { try { return Promise.resolve(h(req, res, next)).catch(next); } catch (e) { next(e); } }));
  }
  const vista = f => (req, res) => res.sendFile(path.join(PUBLIC, f));
  r.get('/login', vista('login.html'));
  r.get('/cambiar-clave', vista('cambiar.html'));
  r.get('/usuarios', soloAdminVista, vista('usuarios.html'));
  r.get('/actividad', soloAdminVista, vista('actividad.html'));

  r.get('/api/auth/captcha', (req, res) => {
    const { svg, cookie } = seg.captcha();
    ponerCookie(res, 'captcha', cookie, 300);
    res.set('Cache-Control', 'no-store').type('image/svg+xml').send(svg);
  });

  r.post('/api/auth/login', async (req, res) => {
    const ip = ipDe(req);
    if (seg.bloqueado(ip)) return res.status(429).json({ error: 'Demasiados intentos. Espera 5 minutos.' });
    if (!seg.captchaOk(cookies(req).captcha, req.body.captcha)) { seg.fallo(ip); return res.status(400).json({ error: 'El código de verificación no coincide.' }); }
    const usuario = String(req.body.usuario || '').trim().toLowerCase(), clave = String(req.body.password || '');
    const u = usuario ? (await query(`SELECT ${COLS_U}, clave_hash FROM usuarios WHERE usuario=$1`, [usuario])).rows[0] : null;
    let cambiar = false;
    if (u && u.activo && seg.verificarClave(clave, u.clave_hash)) {
      await query('UPDATE usuarios SET ultimo_ingreso=now() WHERE usuario=$1', [usuario]);
      cambiar = u.debe_cambiar;
    } else if (!seg.credencialesOk(usuario, clave)) {
      seg.fallo(ip); await espera(1000);
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }
    req.quien = { usuario };
    ponerCookie(res, 'sesion', seg.nuevaSesion(usuario), seg.DURACION);
    res.clearCookie('captcha');
    res.json({ ok: true, cambiar });
  });

  r.get('/logout', (req, res) => {
    res.clearCookie('sesion');
    res.redirect(303, req.query.motivo === 'inactividad' ? '/login?motivo=inactividad' : '/login');
  });

  r.get('/api/yo', (req, res) => {
    const q = req.quien;
    if (!q) return res.json({ usuario: '', nombre: '', es_admin: !activo(), debe_cambiar: false });
    res.json({ usuario: q.usuario, nombre: q.nombre, area: q.area, es_admin: q.es_admin, solo_lectura: q.solo_lectura, debe_cambiar: q.debe_cambiar, emergencia: !!q.emergencia });
  });

  r.post('/api/auth/cambiar', async (req, res) => {
    const q = req.quien;
    if (!q || q.emergencia) return res.status(400).json({ error: 'Este usuario no puede cambiar su contraseña aquí.' });
    const actual = String(req.body.actual || ''), nueva = String(req.body.nueva || '');
    const u = (await query('SELECT clave_hash FROM usuarios WHERE usuario=$1', [q.usuario])).rows[0];
    if (!seg.verificarClave(actual, u.clave_hash)) { await espera(1000); return res.status(400).json({ error: 'La contraseña actual no es correcta.' }); }
    if (nueva === actual) return res.status(400).json({ error: 'La nueva contraseña debe ser distinta de la actual.' });
    const err = seg.claveValida(nueva);
    if (err) return res.status(400).json({ error: err });
    await query('UPDATE usuarios SET clave_hash=$1, debe_cambiar=false, actualizado=now() WHERE usuario=$2', [seg.hashClave(nueva), q.usuario]);
    res.json({ ok: true });
  });

  // ---------- usuarios (solo administrador)
  r.get('/api/usuarios', soloAdmin, async (req, res) => {
    res.json((await query(`SELECT ${COLS_U} FROM usuarios ORDER BY es_admin DESC, nombre`)).rows);
  });
  r.post('/api/usuarios', soloAdmin, async (req, res) => {
    const usuario = String(req.body.usuario || '').trim().toLowerCase(), nombre = String(req.body.nombre || '').trim();
    if (!/^[a-z0-9.\-]{3,30}$/.test(usuario)) return res.status(400).json({ error: 'Usuario: 3 a 30 caracteres en minúsculas (letras, números, punto o guion).' });
    if (!nombre) return res.status(400).json({ error: 'Falta el nombre.' });
    if (seg.APP_USER && usuario === seg.APP_USER.toLowerCase()) return res.status(400).json({ error: 'Ese usuario está reservado.' });
    if ((await query('SELECT 1 FROM usuarios WHERE usuario=$1', [usuario])).rowCount) return res.status(400).json({ error: 'Ese usuario ya existe.' });
    const temporal = seg.claveTemporal(), lectura = !!req.body.solo_lectura;
    await query('INSERT INTO usuarios (usuario, nombre, area, clave_hash, es_admin, solo_lectura) VALUES ($1,$2,$3,$4,$5,$6)',
      [usuario, nombre, String(req.body.area || '').trim(), seg.hashClave(temporal), !!req.body.es_admin && !lectura, lectura]);
    await refrescarHayUsuarios();
    res.locals.audit = { nota: `Usuario ${usuario} (${nombre})${lectura ? ' · solo lectura' : req.body.es_admin ? ' · administrador' : ''}` };
    res.json({ usuario, temporal });
  });
  r.post('/api/usuarios/:u/reset', soloAdmin, async (req, res) => {
    const temporal = seg.claveTemporal();
    const x = await query('UPDATE usuarios SET clave_hash=$1, debe_cambiar=true, actualizado=now() WHERE usuario=$2', [seg.hashClave(temporal), req.params.u.toLowerCase()]);
    if (!x.rowCount) return res.status(404).json({ error: 'No existe el usuario.' });
    res.locals.audit = { nota: `Usuario ${req.params.u.toLowerCase()}` };
    res.json({ temporal });
  });
  r.put('/api/usuarios/:u', soloAdmin, async (req, res) => {
    const u = req.params.u.toLowerCase(), b = req.body, campos = {};
    for (const k of ['nombre', 'area', 'es_admin', 'activo', 'solo_lectura']) if (k in b) campos[k] = b[k];
    if (u === req.quien?.usuario && (campos.activo === false || campos.es_admin === false || campos.solo_lectura))
      return res.status(400).json({ error: 'No puedes quitarte tus propios permisos.' });
    if (campos.solo_lectura) campos.es_admin = false;
    if (campos.es_admin) campos.solo_lectura = false;
    const ks = Object.keys(campos);
    if (!ks.length) return res.status(400).json({ error: 'Sin cambios.' });
    await query(`UPDATE usuarios SET ${ks.map((k, i) => `${k}=$${i + 1}`).join(',')}, actualizado=now() WHERE usuario=$${ks.length + 1}`, [...ks.map(k => campos[k]), u]);
    await refrescarHayUsuarios();
    res.locals.audit = { nota: `Usuario ${u} · ${ks.map(k => `${k} = ${campos[k]}`).join(', ')}` };
    res.json({ ok: true });
  });

  // ---------- actividad (solo administrador)
  r.get('/api/logs', soloAdmin, async (req, res) => {
    const w = [], p = [], { usuario, desde, hasta, texto } = req.query;
    if (usuario) { p.push(usuario); w.push(`usuario=$${p.length}`); }
    if (desde) { p.push(desde); w.push(`momento >= ($${p.length}::date AT TIME ZONE 'America/Lima')`); }
    if (hasta) { p.push(hasta); w.push(`momento < (($${p.length}::date + 1) AT TIME ZONE 'America/Lima')`); }
    if (texto) { p.push('%' + texto + '%'); w.push(`(accion ILIKE $${p.length} OR detalle::text ILIKE $${p.length})`); }
    const L = (await query(`SELECT id, momento AS fecha, usuario, accion, detalle, ip, estado FROM logs ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY momento DESC LIMIT 500`, p)).rows;
    // registros anteriores a este formato: se completan con los datos de la carga o del histórico
    for (const l of L) {
      const d = l.detalle || {};
      if (d.filas != null || l.estado >= 400) continue;
      if (l.accion === 'Nueva carga (preliminar)' && d.archivo) {
        const c = (await query(`SELECT c.id, c.proveedor, count(x.id)::int filas, round(sum(coalesce(x.costo_soles,0)),2)::float total FROM cargas c
          LEFT JOIN data_telecom x ON x.carga_id=c.id WHERE c.archivo=$1 AND c.creado_en <= $2::timestamptz + interval '5 minutes' GROUP BY c.id ORDER BY c.creado_en DESC LIMIT 1`, [d.archivo, l.fecha])).rows[0];
        if (c) Object.assign(d, { operador: c.proveedor, filas: c.filas, total: c.total, carga_id: c.id });
        else d.operador = d.cuerpo?.proveedor;
      } else if (l.accion.startsWith('Cargar histórico') && d.archivo) {
        const c = (await query(`SELECT id FROM cargas WHERE tipo='historico' AND archivo=$1 ORDER BY abs(extract(epoch FROM creado_en - $2::timestamptz)) LIMIT 1`, [d.archivo, l.fecha])).rows[0];
        if (c) {
          const h = (await query(`SELECT count(*)::int filas, round(sum(coalesce(costo_soles,0)),2)::float total FROM data_telecom WHERE carga_id=$1`, [c.id])).rows[0];
          const ops = (await query(`SELECT initcap(lower(trim(proveedor))) op, count(*)::int n FROM data_telecom WHERE carga_id=$1 AND proveedor IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, [c.id])).rows;
          Object.assign(d, h, { operador: ops.map(o => o.op).join(', '), carga_id: c.id });
        }
      }
      l.detalle = d;
    }
    res.json(L);
  });
  return r;
}

module.exports = { proteger, rutas, refrescarHayUsuarios, soloAdmin };
