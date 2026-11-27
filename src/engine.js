// Motor de reglas de carga de facturas de un operador (Claro, Fiberlux, …) -> DATA TELECOM
// Reglas acordadas:
//  1. Cada línea del archivo del proveedor = exactamente 1 fila en DATA TELECOM.
//  2. Se cruza por el número del circuito (sin letras ni guion) contra el último mes con histórico de ese CID.
//  3. De la línea salen: Mes (= mes de emisión), Tipo de Servicio, Recibo, Emisión, Vencimiento y Costo.
//     El resto se copia de la fila previa del CID (local, subcuenta, razón social, CECO, tipo, status, unidad...).
//  4. Cobros de periodos anteriores: van con el Mes de emisión y el periodo se anota en Observación.
//  5. Circuito compartido entre locales: 1 sola fila (primer local del reparto, % = 1) y el reparto se anota en Observación.
//  6. CID sin histórico: se llena con los datos del archivo de Claro y CECO/Subcuenta/Tipo/Status quedan pendientes.
const { cidNum } = require('./columns');

const RAZON = [
  ['BEMBOS', 'BEMBOS S.A.C.', '1002'],
  ['CORPORACION PERUANA', 'CORPERES SAC', '1007'],
  ['NUTRA', 'NUTRA S.A.', '1006'],
  ['ALERT', 'ALERT DELPERU S.A.', '1003'],
  ['EP DE FRANQUICIAS', 'EP DE FRANQUICIAS SAC', '1005'],
  ['EP DE RESTAURANTES', 'EP DE RESTAURANTES S.A.C.', '1004'],
  ['SERVICIOS COMPARTIDOS', 'SERVICIOS COMPARTIDOS DE RESTAURANTES SAC', '1001'],
];
const razon = n => {
  const u = String(n || '').toUpperCase().trim();
  const r = RAZON.find(([k]) => u.startsWith(k));
  return r ? { razon_social: r[1], unidad: r[2] } : { razon_social: String(n || '').trim(), unidad: null };
};

const ym = d => (d ? d.slice(0, 7) : null);
const firstOfMonth = d => d.slice(0, 7) + '-01';
const dm = d => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const dmy = d => `${dm(d)}/${d.slice(0, 4)}`;
const round2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
const pctOf = r => (r.pct ?? r.pct1 ?? 1) || 1;
const norm = s => String(s || '').trim().toLowerCase();

function periodo(l) {
  if (!l.desde || ym(l.desde) >= ym(l.emision)) return null;
  return l.hasta ? `Periodo ${dm(l.desde)}-${dmy(l.hasta)}` : `Periodo desde ${dmy(l.desde)}`;
}

/**
 * @param lines   líneas del archivo de Claro (ver excel.parseClaro)
 * @param history filas existentes de Claro en DATA TELECOM (histórico + cargas confirmadas)
 * @returns { rows, resumen }
 */
function procesarFacturas(lines, history, operador = 'Claro') {
  // cid -> mes -> filas (en orden del consolidado)
  const hist = new Map();
  const add = r => {
    if (!r.cid_num || !r.mes) return;
    if (!hist.has(r.cid_num)) hist.set(r.cid_num, new Map());
    const m = hist.get(r.cid_num);
    const k = ym(r.mes);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  };
  [...history].sort((a, b) => a.orden - b.orden).forEach(add);

  // reparto original (último mes del histórico previo a la carga)
  const reparto = new Map();
  for (const [cid, months] of hist) {
    const last = [...months.keys()].sort().pop();
    const locs = new Map();
    for (const r of months.get(last)) locs.set(r.local, (locs.get(r.local) || 0) + pctOf(r));
    if (locs.size > 1) {
      const t = [...locs.values()].reduce((a, b) => a + b, 0) || 1;
      reparto.set(cid, 'Circuito compartido: ' + [...locs].map(([k, p]) => `${k} ${Math.round((100 * p) / t)}%`).join(' / '));
    }
  }

  const existentes = new Set(history.map(r => `${r.recibo}|${r.cid_num}|${round2(Number(r.costo_soles || r.costo_dolar || 0))}`));
  const rows = [];
  const months = [...new Set(lines.map(l => ym(l.emision)))].sort();
  const resumen = { meses: {}, duplicados: [] };

  for (const month of months) {
    const ls = lines.filter(l => ym(l.emision) === month);
    const cidsMes = new Set(ls.map(l => cidNum(l.circuito)));
    const st = { lineas: ls.length, total: 0, con_historico: 0, sin_historico: 0, compartidas: 0, periodos_anteriores: 0, historico_antiguo: 0 };
    const producidas = [];
    // mes "esperado" = el mes más reciente anterior con datos de Claro
    const prevMonths = new Set();
    for (const m of hist.values()) for (const k of m.keys()) if (k < month) prevMonths.add(k);
    const esperado = [...prevMonths].sort().pop() || null;

    for (const l of ls) {
      const cid = cidNum(l.circuito);
      const obsP = periodo(l);
      st.total += l.monto;
      if (obsP) st.periodos_anteriores++;
      const recibo = String(l.factura).replace(/^(FAC|REC)-/i, '');
      if (existentes.has(`${recibo}|${cid}|${round2(l.monto)}`)) resumen.duplicados.push({ linea: l.linea, recibo, cid, monto: l.monto });
      const dolares = /d[oó]lar/i.test(l.moneda || '');
      const base = {
        cid_num: cid, mes: firstOfMonth(l.emision), tipo_servicio: l.descripcion, recibo,
        fecha_emision: l.emision, fecha_vencimiento: l.vencimiento,
        costo_soles: dolares ? null : round2(l.monto), costo_dolar: dolares ? round2(l.monto) : null,
        linea_archivo: l.linea,
      };
      const cambiados = ['mes', 'tipo_servicio', 'recibo', 'fecha_emision', 'fecha_vencimiento', dolares ? 'costo_dolar' : 'costo_soles'];

      const months_ = hist.has(cid) ? [...hist.get(cid).keys()].filter(k => k < month).sort() : [];
      if (!months_.length) {
        const rz = razon(l.razon);
        const suc = String(l.sucursal || '').trim();
        producidas.push({
          ...base, local: suc, subcuenta: null, cid, pct1: 1, pct: 1,
          servicio: /internet/i.test(l.descripcion) ? 'Internet' : 'Datos', proveedor: operador, estado: 'Nuevo',
          observacion: obsP, razon_social: rz.razon_social, ceco: null, tipo: null, status: null, unidad: rz.unidad,
          nombre_tienda: suc, gasto: 'Internet', origen: 'nuevo',
          campos_cambiados: [...cambiados, ...(obsP ? ['observacion'] : [])],
        });
        st.sin_historico++;
        continue;
      }
      const pm = months_[months_.length - 1];
      if (esperado && pm !== esperado) st.historico_antiguo++;
      const prev = hist.get(cid).get(pm);
      // plantilla: primera fila del reparto; si en ese local hay una fila del mismo servicio, esa
      const firstLocal = prev[0].local;
      const plantilla = prev.find(r => r.local === firstLocal && norm(r.tipo_servicio) === norm(l.descripcion)) || prev[0];
      const notas = [obsP, reparto.get(cid)].filter(Boolean);
      const { id, orden, carga_id, origen, campos_cambiados, fila_plantilla, linea_archivo, ...copia } = plantilla;
      producidas.push({
        ...copia, ...base, pct1: 1, pct: 1, n: null,
        observacion: notas.length ? notas.join(' | ') : null,
        origen: 'linea_con_historico', fila_plantilla: orden,
        campos_cambiados: [...cambiados, ...(notas.length ? ['observacion'] : [])],
      });
      st.con_historico++;
      if (reparto.has(cid)) st.compartidas++;
    }
    // circuitos del mes esperado que no vinieron
    const noVinieron = [];
    for (const [cid, m] of hist) {
      const last = [...m.keys()].filter(k => k < month).sort().pop();
      if (last && last === esperado && !cidsMes.has(cid)) for (const r of m.get(last)) noVinieron.push({ orden: r.orden, local: r.local, cid: r.cid, razon_social: r.razon_social, ceco: r.ceco, tipo_servicio: r.tipo_servicio, recibo: r.recibo, costo_soles: r.costo_soles });
    }
    // lo producido en este mes pasa a ser histórico del siguiente
    producidas.forEach((r, i) => add({ ...r, orden: 1e9 + rows.length + i }));
    rows.push(...producidas);
    st.total = round2(st.total);
    st.filas = producidas.length;
    st.total_cargado = round2(producidas.reduce((a, r) => a + Number(r.costo_soles || 0) + Number(r.costo_dolar || 0), 0));
    st.mes_comparado = esperado;
    st.no_vinieron = noVinieron;
    resumen.meses[month] = st;
  }
  resumen.lineas = lines.length;
  resumen.filas = rows.length;
  resumen.total_archivo = round2(lines.reduce((a, l) => a + l.monto, 0));
  return { rows, resumen };
}

module.exports = { procesarFacturas, procesarClaro: (l, h) => procesarFacturas(l, h, 'Claro') };
