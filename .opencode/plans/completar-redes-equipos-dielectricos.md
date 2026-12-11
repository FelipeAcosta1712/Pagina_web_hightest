# Plan: Completar los 8 procesos incompletos de REDES Y EQUIPOS DIELÉCTRICOS SAS

## Estado actual (verificado en BD, solo lectura)
- 14 procesos del cliente; **8 incompletos**, 6 completos.

## Caso A — Datos de firmante faltantes (4 procesos)
`R26 0345, 0236, 0209, 0204` (todos Finalizados; firmas ya registradas)
- Borrador shared con items, campos de firmante vacíos; sin fuente histórica.
- **Datos aprobados por el usuario** (mismo valor en recepción y entrega):
  - Cliente: `José Parra` / `79.241.252` / `Conductor`
  - Rep. HT: `William Casallas` / `Técnico de Ensayos`

## Caso B — Firmas del cliente faltantes (4 procesos)
`R26 0098, 0077, 0058, 0043` (datos del formulario ya correctos)
- Firmas rec y ent 100% recuperables: `borradores_ac` (comercialhightest1 primero, administrador.felipe respaldo) + `borradores_backup` fallback.

## Ejecución (script en %TEMP%\opencode\completar_redes_equipos.js)
1. Cargar credenciales del `.env` y `@supabase/supabase-js` desde node_modules del proyecto.
2. Caso A: función real `update_completitud_proceso` con `campos` (los 10 campos de firmantes) por proceso; reintentos hasta 10 con 8-15 s entre intentos (statement_timeout).
3. Caso B: extraer firmas canvas (`signatureCanvasRecepcion`/`signatureCanvas`, `signatureCanvasEntrega`) y aplicar con `firmas`; mismos reintentos.
4. Espera 3 s entre procesos.

## Verificación
- Recalcular completitud de los 14 procesos.
- Esperado: **14/14 completos**.

## Riesgos controlados
- Solo campos de firmante / firmas; items, estados y cantidades intactos.
- Bloqueo optimista del endpoint oficial + reintentos externos; log por proceso.
