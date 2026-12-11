# Plan: MEKK SAS — 70 procesos incompletos (lotes aprobados por el usuario)

## Estado actual (verificado en BD, solo lectura)
- 119 procesos del cliente; **70 incompletos**, 49 completos.

## Decisiones del usuario
- **Lote 1 (14 procesos, solo firmas faltantes)**: EJECUTAR → R26 0139, 0136, 0130, 0112, 0087, 0083, 0075, 0070, 0067, 0059, 0050, 0041, 0036, 0026. Firmas rec+ent recuperables de borradores_ac (comercial primero, admin respaldo) + borradores_backup.
- **Lote 2 (4 procesos parciales)**: NO ejecutar → R26 0146, 0145, 0156, 0170 quedan para firma manual completa.
- **Lote 3 (51 procesos sin datos)**: EJECUTAR → R26 0545, 0544, 0440, 0425, 0424, 0422, 0401, 0400, 0394, 0392, 0386, 0379, 0378, 0375, 0374, 0372, 0367, 0366, 0364, 0355, 0354, 0343, 0340, 0339, 0331, 0323, 0310, 0303, 0298, 0297, 0291, 0285, 0279, 0270, 0264, 0249, 0244, 0222, 0219, 0211, 0206, 0205, 0203, 0202, 0196, 0195, 0192, 0188, 0182, 0181, 0173.
  - Datos aprobados (rec y entrega): Cliente `Janer Meza` / `1.082.886.918` / `Almacén` + Rep. HT `William Casallas` / `Técnico de Ensayos`.

## Ejecución (script en %TEMP%\opencode\completar_mekk.js)
1. Cargar credenciales del `.env` y supabase-js del proyecto.
2. Lote 1: extraer firmas canvas de borradores_ac/backup y aplicar con `update_completitud_proceso` (`firmas`); reintentos hasta 10 (8-15 s) por statement_timeout.
3. Lote 3: aplicar `campos` (10 campos de firmantes) con el mismo endpoint; reintentos.
4. Espera 2-3 s entre procesos.

## Verificación
- Recalcular completitud de los 119 procesos.
- Esperado: incompletos bajan de 70 a **9**:
  - 4 del Lote 2 no ejecutado (R26 0146, 0145, 0156, 0170 — firma manual).
  - 5 con firma de entrega no recuperable (R26 0545, 0544, 0394, 0339, 0331 — firma manual).

## Riesgos controlados
- Solo campos de firmante / firmas; items, estados y cantidades intactos.
- Bloqueo optimista del endpoint oficial + reintentos externos; log por proceso.
