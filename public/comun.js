// Utilidades compartidas: navegación, sesión y cierre por inactividad (mismo esquema que el Gestor de Proyectos TyT NGR)
const _fetch = window.fetch.bind(window);
window.fetch = async (...a) => { const r = await _fetch(...a); if (r.status === 401 && String(a[0]).startsWith("/api/") && !String(a[0]).startsWith("/api/auth")) location.href = "/login"; return r; };
const _esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));

function nav(activa) {
  const tabs = [["/", "Cargas"], ["/graficos", "Gráficos"]];
  document.body.insertAdjacentHTML("afterbegin", `<nav class="tabs"><div class="brand">DATA TELECOM · TyT NGR</div>
    <div class="tablist">${tabs.map(([h, t]) => `<a href="${h}" class="${t === activa ? "on" : ""}">${t}</a>`).join("")}</div>
    <span class="quien" id="quien"></span><a href="/logout" class="salir">Salir</a></nav>`);
  return fetch("/api/yo").then(r => r.ok ? r.json() : null).then(y => {
    window.YO_SESION = y; if (!y) return y;
    if (y.es_admin) document.querySelector("nav.tabs .tablist").insertAdjacentHTML("beforeend",
      `<a href="/usuarios" class="${activa === "Usuarios" ? "on" : ""}">Usuarios</a><a href="/actividad" class="${activa === "Actividad" ? "on" : ""}">Actividad</a>`);
    if (y.solo_lectura) {
      document.body.classList.add("lectura");
      document.getElementById("quien").insertAdjacentHTML("beforebegin", '<span class="chip-lectura" title="Puedes consultar y descargar; no puedes modificar información.">👁 Solo lectura</span>');
    }
    if (y.nombre) document.getElementById("quien").innerHTML = `${_esc(y.nombre)}${y.emergencia ? "" : ' · <a href="/cambiar-clave">cambiar contraseña</a>'}`;
    return y;
  }).catch(() => null);
}

// ---------- cierre por inactividad: aviso al minuto 9, cierre al minuto 10 (compartido entre pestañas)
(() => {
  if (location.pathname === "/login" || location.pathname === "/cambiar-clave") return;
  const LIMITE = 10 * 60 * 1000, AVISO = 9 * 60 * 1000, K = "data_telecom_actividad";
  const marcar = () => { try { localStorage.setItem(K, String(Date.now())); } catch (e) {} };
  const ultima = () => { try { return +localStorage.getItem(K) || Date.now(); } catch (e) { return Date.now(); } };
  let caja = null;
  function quitar() { if (caja) { caja.remove(); caja = null; } }
  function avisar(seg) {
    if (!caja) {
      caja = document.createElement("div");
      caja.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:9999;display:grid;place-items:center";
      caja.innerHTML = `<div style="background:#fff;border-radius:14px;padding:22px 24px;max-width:430px;box-shadow:0 20px 50px rgba(0,0,0,.25);font:14px/1.5 system-ui,sans-serif;color:#1f2430">
        <b style="font-size:17px">¿Sigues ahí?</b>
        <p style="margin:8px 0 4px">Por seguridad, la aplicación se cerrará en <b id="idleSeg"></b> segundos por inactividad.</p>
        <p style="margin:4px 0;color:#6b7280;font-size:13px">Las cargas preliminares y lo que ya editaste quedan guardados.</p>
        <div style="display:flex;justify-content:flex-end;margin-top:14px">
          <button id="idleSeguir" style="font:inherit;border:0;background:#9a6516;color:#fff;border-radius:9px;padding:8px 14px;cursor:pointer">Seguir trabajando</button></div></div>`;
      document.body.appendChild(caja);
      caja.querySelector("#idleSeguir").onclick = () => { marcar(); quitar(); fetch("/api/yo").catch(() => {}); };
    }
    caja.querySelector("#idleSeg").textContent = seg;
  }
  ["mousemove", "mousedown", "keydown", "scroll", "touchstart", "wheel"].forEach(ev => addEventListener(ev, () => { if (!caja) marcar(); }, {passive: true}));
  marcar();
  setInterval(() => {
    const quieto = Date.now() - ultima();
    if (quieto >= LIMITE) location.href = "/logout?motivo=inactividad";
    else if (quieto >= AVISO) avisar(Math.ceil((LIMITE - quieto) / 1000));
    else quitar();
  }, 1000);
  let ping = 0;   // con actividad, renueva la sesión del servidor (máximo una vez por minuto)
  setInterval(() => { if (Date.now() - ultima() < 60000 && Date.now() - ping > 60000) { ping = Date.now(); fetch("/api/yo").catch(() => {}); } }, 15000);
})();
