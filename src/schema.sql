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
CREATE UNIQUE INDEX IF NOT EXISTS ux_dt_orden ON data_telecom (orden);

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
