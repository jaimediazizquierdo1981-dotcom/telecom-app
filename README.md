# DATA TELECOM · Carga de facturas de telecom (NGR)

App web para agregar las facturas de Claro al consolidado **DATA TELECOM** con reglas fijas, preliminar y validación antes de confirmar.
Stack: Node.js/Express + PostgreSQL, desplegable en Render.

## Reglas de carga (motor en `src/engine.js`)
1. **1 línea del archivo = 1 fila** en el consolidado (la app bloquea la carga si no cuadra).
2. Cruce por **número de circuito** (`CID.1964779` → `1964779`) contra el último mes con histórico de ese CID.
3. De la línea salen **Mes (= mes de emisión), Tipo de Servicio, Recibo (sin FAC-/REC-), Emisión, Vencimiento y Costo** → amarillo.
   El resto (local, subcuenta, razón social, CECO, tipo, status, unidad…) se copia de la fila previa del CID.
4. **Cobros de periodos anteriores**: van con el Mes de emisión; el periodo se anota en Observación.
5. **Circuito compartido** entre locales: una sola fila (primer local, % = 1) y el reparto se anota en Observación.
6. **CID sin histórico**: se llena con los datos de Claro (sucursal, razón social normalizada, unidad); Subcuenta, CECO, Tipo y Status quedan **en rojo** para completar.
7. Control de **posibles duplicados** (mismo recibo + CID + monto ya cargado) y de **circuitos que no vinieron** respecto al mes anterior.

## Seguridad (mismo esquema que el Gestor de Proyectos TyT NGR)
- Login con usuario, contraseña y **captcha propio**; bloqueo por IP tras 5 intentos fallidos (5 min).
- Contraseñas guardadas solo como huella **PBKDF2-SHA256** con sal por usuario; contraseña temporal al crear/resetear y cambio obligatorio en el primer ingreso.
- Sesión firmada (HMAC) en cookie `httpOnly`, `secure`, `sameSite=lax`; **se cierra a los 10 minutos sin actividad** (aviso al minuto 9).
- Roles: **Administrador** (usuarios, actividad, histórico), **Usuario** (carga y confirma) y **Solo lectura** (consulta y descarga).
- **Actividad**: log de auditoría de ingresos, cargas, ediciones, confirmaciones, descargas y usuarios (sin contraseñas).
- Usuario de emergencia (administrador) por variables `APP_USER` / `APP_PASSWORD`. `SESSION_SECRET` firma las sesiones.

## Meses independientes
- Cada **mes de trabajo** es un maestro independiente: tiene su propio maestro (Excel subido para ese mes) y sus propias cargas.
- Las cargas de un mes se cruzan y se suman **solo** al maestro de ese mes; nada pasa de un mes a otro.
- **Cerrar periodo** guarda el consolidado del mes como su nuevo maestro vigente (los otros meses no se tocan).

## Periodo
- Durante el periodo se suben cargas de **varios operadores** (Claro con su formato EMITIDOS; el resto con la **plantilla estándar** descargable). Pueden convivir varias en Preliminar.
- Cada carga **procesada** se agrega al final del consolidado vigente, en el orden en que se procesa.
- **Cerrar periodo** (administrador): congela el consolidado (histórico vigente + cargas procesadas) como una **nueva base histórica vigente** "Cierre <periodo>". La base anterior queda Reemplazada y las cargas pasan a **Cerrado**. Requiere que no haya preliminares abiertos.

## Flujo
1. **Histórico (versiones):** sección "Histórico" → subir el maestro Excel (hoja DATA TELECOM). Cada subida crea una versión **Vigente**; la anterior y las cargas procesadas sobre ella quedan **Reemplazadas** (se conservan para consulta y descarga).
2. **Nueva carga:** subir el archivo EMITIDOS de Claro → se genera un **preliminar** (no toca el consolidado).
3. Revisar totales y resumen por mes; completar pendientes en pantalla ("Aplicar al CID" copia los datos a todas las líneas del mismo circuito).
4. **Procesar** → la carga pasa de **Preliminar** a **Procesado** y sus filas entran al consolidado. También se puede **descartar**.
5. Descargar el **preliminar** (incluye hoja "No vinieron") o el **consolidado** completo en Excel.

## Correr local
```bash
cp .env.example .env      # ajustar DATABASE_URL
npm install
npm run migrate
npm run seed -- "/ruta/DATOS_TELECOM.xlsx"   # opcional: histórico por consola
npm start                 # http://localhost:3000
```

## Desplegar en Render
1. Subir el repo a GitHub.
2. Render → **New → Blueprint** → seleccionar el repo (usa `render.yaml`: web service + PostgreSQL).
3. Definir `APP_PASSWORD` (usuario de emergencia `admin`). `SESSION_SECRET` se genera solo.
4. Entrar como `admin`, crear los usuarios en **Usuarios** y cargar el histórico desde la sección "Histórico".

## Estructura
```
src/server.js    API + archivos estáticos
src/engine.js    reglas de cruce Claro → DATA TELECOM
src/excel.js     lectura de Claro (SheetJS), lectura del maestro y exportación (ExcelJS)
src/schema.sql   tablas cargas y data_telecom
public/index.html interfaz
scripts/         migrate y seed
```

## Pendiente (siguientes fases)
- Fiberlux (lectura de factura PDF con Claude API) y otros proveedores.
- Sugerencia de local/CECO para CID nuevos por nombre de sucursal.
- Automatización con n8n (archivo por correo/Drive → preliminar → aviso).
