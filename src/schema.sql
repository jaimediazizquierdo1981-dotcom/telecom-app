-- Consolidado DATA TELECOM: una fila por registro, igual que la hoja Excel
CREATE TABLE IF NOT EXISTS cargas (
  id            SERIAL PRIMARY KEY,
  proveedor     TEXT NOT NULL,
  archivo       TEXT NOT NULL,
  estado        TEXT NOT NULL DEFAULT 'preliminar',   -- preliminar | confirmada
  lineas        INTEGER NOT NULL DEFAULT 0,
  total_archivo NUMERIC(14,2) NOT NULL DEFAULT 0,
  resumen       JSONB NOT NULL DEFAULT '{}',
  creado_por    TEXT,
  creado_en     TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmado_en TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS data_telecom (
  id                 SERIAL PRIMARY KEY,
  orden              INTEGER NOT NULL,            -- posición en el consolidado (fila Excel)
  carga_id           INTEGER REFERENCES cargas(id) ON DELETE CASCADE,  -- NULL = histórico migrado
  n                  TEXT,
  local              TEXT,
  subcuenta          TEXT,
  cid                TEXT,
  cid_num            TEXT,                        -- solo dígitos, sin ceros a la izquierda
  telefono           TEXT,
  pct1               NUMERIC,
  pct                NUMERIC,
  diferencia         NUMERIC,
  servicio           TEXT,
  proveedor          TEXT,
  mes                DATE,
  estado             TEXT,
  observacion        TEXT,
  estado_factura     TEXT,
  razon_social       TEXT,
  ceco               TEXT,
  tipo               TEXT,
  status             TEXT,
  unidad             TEXT,
  refacturacion      TEXT,
  nombre_tienda      TEXT,
  gasto              TEXT,
  tipo_servicio      TEXT,
  bw                 TEXT,
  recibo             TEXT,
  fecha_emision      DATE,
  fecha_vencimiento  DATE,
  costo_dolar        NUMERIC(14,2),
  costo_soles        NUMERIC(14,2),
  -- metadatos de la carga
  origen             TEXT,                        -- historico | linea_con_historico | nuevo
  campos_cambiados   TEXT[] NOT NULL DEFAULT '{}',-- se pintan en amarillo
  fila_plantilla     INTEGER,                     -- orden de la fila de la que se copiaron los datos
  linea_archivo      INTEGER                      -- n° de línea en el archivo del proveedor
);

CREATE INDEX IF NOT EXISTS ix_dt_cid ON data_telecom (proveedor, cid_num, mes);
CREATE INDEX IF NOT EXISTS ix_dt_carga ON data_telecom (carga_id);
-- (orden ya no es único: conviven varias versiones del histórico)

-- Usuarios de la aplicación (la contraseña nunca se guarda: solo su huella PBKDF2 con sal)
CREATE TABLE IF NOT EXISTS usuarios (
  usuario        TEXT PRIMARY KEY,
  nombre         TEXT NOT NULL,
  area           TEXT,
  clave_hash     TEXT NOT NULL,
  es_admin       BOOLEAN NOT NULL DEFAULT false,
  solo_lectura   BOOLEAN NOT NULL DEFAULT false,
  debe_cambiar   BOOLEAN NOT NULL DEFAULT true,
  activo         BOOLEAN NOT NULL DEFAULT true,
  ultimo_ingreso TIMESTAMPTZ,
  creado         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Log de auditoría: quién hizo qué y cuándo
CREATE TABLE IF NOT EXISTS logs (
  id      SERIAL PRIMARY KEY,
  momento TIMESTAMPTZ NOT NULL DEFAULT now(),
  usuario TEXT,
  accion  TEXT NOT NULL,
  detalle JSONB,
  ip      TEXT,
  estado  INTEGER
);
CREATE INDEX IF NOT EXISTS ix_logs_momento ON logs (momento DESC);

-- ===== Versiones del histórico y estados (v2) =====
-- cargas.tipo: historico | incremental
-- estados: historico -> vigente | reemplazado ; incremental -> preliminar | procesado | reemplazado
ALTER TABLE cargas ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'incremental';
ALTER TABLE cargas ADD COLUMN IF NOT EXISTS reemplazado_en TIMESTAMPTZ;
UPDATE cargas SET estado = 'procesado' WHERE estado = 'confirmada';
DROP INDEX IF EXISTS ux_dt_orden;
CREATE INDEX IF NOT EXISTS ix_dt_orden ON data_telecom (orden);
-- el histórico migrado antes de versionar (filas sin carga) pasa a ser la versión 1 vigente
DO $$
DECLARE nid INTEGER;
BEGIN
  IF EXISTS (SELECT 1 FROM data_telecom WHERE carga_id IS NULL) THEN
    INSERT INTO cargas (tipo, proveedor, archivo, estado, lineas, total_archivo, creado_por, creado_en, confirmado_en)
    SELECT 'historico', 'Varios',
      coalesce((SELECT detalle->>'archivo' FROM logs WHERE accion LIKE 'Cargar histórico%' AND estado < 400 ORDER BY momento DESC LIMIT 1), 'Maestro DATA TELECOM (migración inicial)'),
      'vigente', count(*), coalesce(sum(costo_soles), 0),
      (SELECT usuario FROM logs WHERE accion LIKE 'Cargar histórico%' AND estado < 400 ORDER BY momento DESC LIMIT 1),
      coalesce((SELECT momento FROM logs WHERE accion LIKE 'Cargar histórico%' AND estado < 400 ORDER BY momento DESC LIMIT 1), now()), now()
    FROM data_telecom WHERE carga_id IS NULL
    RETURNING id INTO nid;
    UPDATE data_telecom SET carga_id = nid WHERE carga_id IS NULL;
  END IF;
END $$;

-- ===== Cierre de periodo (v3) =====
-- estado 'cerrado': carga incremental procesada que quedó incluida en un cierre de periodo
ALTER TABLE cargas ADD COLUMN IF NOT EXISTS periodo TEXT;
ALTER TABLE cargas ADD COLUMN IF NOT EXISTS origen TEXT;          -- historico: excel | cierre
ALTER TABLE cargas ADD COLUMN IF NOT EXISTS cerrado_en INTEGER;   -- id de la versión de cierre que la incluyó

-- ===== Mes de trabajo (v4) =====
-- cargas.periodo = 'YYYY-MM' (mes de trabajo). Las cargas incrementales sin mes toman el de su creación.
UPDATE cargas SET periodo = to_char(creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM')
  WHERE tipo = 'incremental' AND (periodo IS NULL OR periodo !~ '^\d{4}-\d{2}$');
-- cierres hechos antes del selector de mes guardaban el nombre ("Diciembre 2026"): se pasan a 'YYYY-MM'
UPDATE cargas SET periodo = split_part(periodo, ' ', 2) || '-' || lpad((array_position(ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','setiembre','octubre','noviembre','diciembre'],
    replace(lower(split_part(periodo, ' ', 1)), 'septiembre', 'setiembre')))::text, 2, '0')
  WHERE tipo = 'historico' AND origen = 'cierre' AND periodo ~* '^[a-záéíóú]+ \d{4}$'
    AND array_position(ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','setiembre','octubre','noviembre','diciembre'],
        replace(lower(split_part(periodo, ' ', 1)), 'septiembre', 'setiembre')) IS NOT NULL;
-- bases históricas subidas desde Excel: pertenecen al mes en que se subieron
UPDATE cargas SET periodo = to_char(creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM')
  WHERE tipo = 'historico' AND coalesce(origen, 'excel') <> 'cierre' AND (periodo IS NULL OR periodo !~ '^\d{4}-\d{2}$');
