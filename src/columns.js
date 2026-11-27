// Mapeo columnas de la hoja DATA TELECOM (fila 2 = encabezados) <-> campos de la tabla
const COLUMNS = [
  ['A', 'n', 'n°'], ['B', 'local', 'Local'], ['C', 'subcuenta', 'Subcuenta'], ['D', 'cid', 'CID / Negocio'],
  ['E', 'telefono', 'Teléfono'], ['F', 'pct1', '1Er Porcentaje'], ['G', 'pct', 'Porcentaje %'],
  ['H', 'diferencia', 'Diferencia'], ['I', 'servicio', 'Servicio'], ['J', 'proveedor', 'Proveedor'],
  ['K', 'mes', 'Mes'], ['L', 'estado', 'Estado'], ['M', 'observacion', 'Observación'],
  ['N', 'estado_factura', 'ESTADO DE FACTURA'], ['O', 'razon_social', 'Razón Social'], ['P', 'ceco', 'CECO'],
  ['Q', 'tipo', 'Tipo'], ['R', 'status', 'Status'], ['S', 'unidad', 'unidad'], ['T', 'refacturacion', 'Refacturación'],
  ['U', 'nombre_tienda', 'Nombre de Tiendas'], ['V', 'gasto', 'Gasto'], ['W', 'tipo_servicio', 'Tipo de Servicio'],
  ['X', 'bw', 'BW'], ['Y', 'recibo', 'Recibo'], ['Z', 'fecha_emision', 'Fecha de Emisión'],
  ['AA', 'fecha_vencimiento', 'Fecha de Vencimiento'], ['AB', 'costo_dolar', 'Costo Dolar'], ['AC', 'costo_soles', 'Costo Soles'],
];
const NUMERIC = new Set(['pct1', 'pct', 'diferencia', 'costo_dolar', 'costo_soles']);
const DATES = new Set(['mes', 'fecha_emision', 'fecha_vencimiento']);
const FIELDS = COLUMNS.map(c => c[1]);
// Campos internos que el usuario completa cuando un circuito no tiene histórico (se pintan en rojo si faltan)
const PENDIENTES = ['subcuenta', 'ceco', 'tipo', 'status'];

const cidNum = v => (v === null || v === undefined ? '' : String(v).replace(/\D/g, '').replace(/^0+/, ''));

module.exports = { COLUMNS, NUMERIC, DATES, FIELDS, PENDIENTES, cidNum };
