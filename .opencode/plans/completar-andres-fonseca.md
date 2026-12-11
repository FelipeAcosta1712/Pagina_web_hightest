# Plan: Completar los 10 procesos incompletos de ANDRES FONSECA

## Estado actual (verificado en BD, solo lectura)
- 21 procesos del cliente; **10 incompletos**, 11 completos.

## Caso A — Datos de firmante faltantes (6 procesos)
`R26 0350, 0309, 0281, 0226, 0185, 0184`
- Tienen borrador shared con items, campos de firmante vacíos. Sin fuente histórica (borradores_ac vacío para ellos).
- **Datos aprobados por el usuario** (mismo valor en recepción y entrega):
  - Cliente: `Andres Fonseca` / `80.757.797` / `Jefe`
  - Rep. HT: `Juan Pablo Gonzalez` / `Comercial`

## Caso B — Firmas del cliente faltantes (4 procesos)
`R26 0110, 0073, 0071, 0033`
- Datos del formulario ya presentes; firmas 100% recuperables de `borradores_ac` (usuario comercial primero, admin respaldo) + `borradores_backup` como fallback.

## Ejecución (script en %TEMP%\opencode\completar_fonseca.js)
1. Cargar credenciales del `.env` del proyecto y `@supabase/supabase-js` desde node_modules del proyecto.
2. Caso A: invocar la función real `update_completitud_proceso` (netlify/functions/conectar.js) con `campos` por cada uno de los 6; reintentos hasta 6 con 8 s entre intentos (statement_timeout).
3. Caso B: leer firmas canvas (`signatureCanvasRecepcion`/`signatureCanvas`, `signatureCanvasEntrega`) de borradores_ac/backup y aplicar con `firmas`; mismos reintentos.
4. Espera de 3 s entre procesos para no saturar la fila pesada de borradores.

## Verificación
- Recalcular completitud de los 21 procesos (firmas BD + canvas + datos del borrador shared).
- Esperado: **21/21 completos**.

## Riesgos controlados
- Solo se escriben campos de firmante / firmas; items, estados y cantidades intactos.
- Bloqueo optimista del endpoint oficial (hasta 4 reintentos internos) + reintentos externos.
- Todo proceso por proceso con log; los fallos se reportan sin revertir los demás.
