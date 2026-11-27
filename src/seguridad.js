// Seguridad (mismo esquema que el Gestor de Proyectos TyT NGR):
// login con usuario, contraseña y captcha propio; sesión firmada en cookie (HMAC) que vence a los 10 min sin actividad;
// contraseñas solo como huella PBKDF2-SHA256 con sal por usuario; bloqueo por IP tras 5 intentos fallidos en 5 min.
const crypto = require('crypto');

const APP_USER = (process.env.APP_USER || '').trim();
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SECRETO = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DURACION = 10 * 60;                       // segundos; se renueva con cada solicitud
const SEGURA = process.env.DEV !== '1';         // cookies solo por HTTPS (en local: DEV=1)
const ITER = 260000;
const INTENTOS = new Map();                     // ip -> marcas de tiempo de intentos fallidos

const igual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const firmar = t => crypto.createHmac('sha256', SECRETO).update(t).digest('hex');

function hashClave(clave) {
  const sal = crypto.randomBytes(16).toString('hex');
  const h = crypto.pbkdf2Sync(clave, Buffer.from(sal, 'hex'), ITER, 32, 'sha256').toString('hex');
  return `pbkdf2_sha256$${ITER}$${sal}$${h}`;
}
function verificarClave(clave, guardado) {
  try {
    const [alg, it, sal, h] = String(guardado).split('$');
    const calc = crypto.pbkdf2Sync(clave, Buffer.from(sal, 'hex'), Number(it), 32, 'sha256').toString('hex');
    return alg === 'pbkdf2_sha256' && igual(calc, h);
  } catch { return false; }
}
function claveTemporal() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let s = ''; for (let i = 0; i < 10; i++) s += a[crypto.randomInt(a.length)];
  return s + '!#$%*?'[crypto.randomInt(6)];
}
function claveValida(c) {
  if (c.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (!/\d/.test(c) || !/[a-zA-Z]/.test(c)) return 'La contraseña debe combinar letras y números.';
  return null;
}

function usuarioSesion(cookie) {
  const [u, vence, f] = String(cookie || '').split('|');
  if (!u || !vence || !f) return null;
  return igual(f, firmar(`${u}|${vence}`)) && Number(vence) > Date.now() / 1000 ? u : null;
}
function nuevaSesion(usuario) {
  const u = String(usuario || APP_USER).toLowerCase();
  const vence = Math.floor(Date.now() / 1000) + DURACION;
  return `${u}|${vence}|${firmar(`${u}|${vence}`)}`;
}

function bloqueado(ip) {
  const ahora = Date.now();
  const l = (INTENTOS.get(ip) || []).filter(t => ahora - t < 300000);
  INTENTOS.set(ip, l);
  return l.length >= 5;
}
const fallo = ip => INTENTOS.set(ip, [...(INTENTOS.get(ip) || []), Date.now()]);

// usuario de emergencia (administrador) definido en variables de entorno
const credencialesOk = (u, c) => Boolean(APP_USER && APP_PASSWORD) && igual(u.toLowerCase(), APP_USER.toLowerCase()) && igual(c, APP_PASSWORD);

function captcha() {
  const A = 'ABCDEFGHJKLMNPRSTUVWXYZ23456789';
  let codigo = ''; for (let i = 0; i < 5; i++) codigo += A[crypto.randomInt(A.length)];
  const vence = String(Math.floor(Date.now() / 1000) + 300);
  const r = (a, b) => a + Math.random() * (b - a), ri = (a, b) => Math.floor(r(a, b + 1));
  const p = ['<svg xmlns="http://www.w3.org/2000/svg" width="180" height="56" viewBox="0 0 180 56">',
    '<defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#eef2ff"/><stop offset="1" stop-color="#e0f2fe"/></linearGradient></defs>',
    '<rect width="180" height="56" rx="10" fill="url(#g)"/>'];
  for (let i = 0; i < 6; i++) p.push(`<path d="M${ri(0, 40)},${ri(5, 50)} C${ri(40, 90)},${ri(0, 56)} ${ri(90, 140)},${ri(0, 56)} ${ri(140, 180)},${ri(5, 50)}" stroke="hsl(${ri(200, 280)},50%,70%)" stroke-width="${r(1, 2).toFixed(1)}" fill="none"/>`);
  for (let i = 0; i < 35; i++) p.push(`<circle cx="${ri(0, 180)}" cy="${ri(0, 56)}" r="${r(0.6, 1.5).toFixed(1)}" fill="#94a3b8"/>`);
  [...codigo].forEach((ch, i) => {
    const x = 22 + i * 30 + ri(-3, 3), y = 38 + ri(-5, 5), rot = ri(-25, 25);
    p.push(`<text x="${x}" y="${y}" font-family="Verdana,Arial" font-size="${ri(24, 30)}" font-weight="700" fill="hsl(${ri(215, 265)},60%,${ri(28, 42)}%)" transform="rotate(${rot} ${x} ${y})">${ch}</text>`);
  });
  p.push('</svg>');
  return { svg: p.join(''), cookie: `${vence}|${firmar(codigo + '|' + vence)}` };
}
function captchaOk(cookie, escrito) {
  const [vence, f] = String(cookie || '').split('|');
  if (!vence || !f) return false;
  return Number(vence) > Date.now() / 1000 && igual(f, firmar(String(escrito || '').trim().toUpperCase() + '|' + vence));
}

module.exports = { APP_USER, APP_PASSWORD, DURACION, SEGURA, hashClave, verificarClave, claveTemporal, claveValida,
  usuarioSesion, nuevaSesion, bloqueado, fallo, credencialesOk, captcha, captchaOk };
