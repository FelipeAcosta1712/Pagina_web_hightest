const { createClient } = require('@supabase/supabase-js');

const jsonHeaders = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
};

const jsonResponse = (statusCode, payload, extraHeaders) => ({
    statusCode,
    headers: Object.assign({}, jsonHeaders, extraHeaders || {}),
    body: JSON.stringify(payload)
});

const normalizeText = (value) => String(value ?? '').trim();

const STATUS_LABELS = {
    recepcion: 'Recepción',
    lavado: 'Lavado',
    'en-proceso-de-ensayo': 'Proceso de ensayo',
    'entrega-cliente': 'Entrega cliente',
    'informe-de-ensayo': 'Informe',
    finalizado: 'Finalizado'
};

const normalizeStatusKey = (value) => {
    const text = normalizeText(value).toLowerCase();
    if (!text) return '';

    const direct = Object.keys(STATUS_LABELS).find((key) => key === text);
    if (direct) return direct;

    const compact = text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[_\s]+/g, '-');

    const aliasMap = {
        recepcion: 'recepcion',
        lavado: 'lavado',
        'proceso-de-ensayo': 'en-proceso-de-ensayo',
        'en-proceso-de-ensayo': 'en-proceso-de-ensayo',
        'entrega-cliente': 'entrega-cliente',
        informe: 'informe-de-ensayo',
        'informe-de-ensayo': 'informe-de-ensayo',
        finalizado: 'finalizado'
    };

    return aliasMap[compact] || text;
};

const buildStatusCandidates = (value) => {
    const key = normalizeStatusKey(value);
    const label = STATUS_LABELS[key] || normalizeText(value);
    const candidates = [key, label, label.toUpperCase()];
    return [...new Set(candidates.filter(Boolean))];
};

const pickFirstValue = (row, keys) => {
    for (const key of keys) {
        if (row && row[key] != null && String(row[key]).trim() !== '') {
            return row[key];
        }
    }
    return '';
};

const crypto = require('crypto');

// ═══════════════════════════════════════════════════════════════
// SESIONES Y SEGURIDAD DE CLIENTES (módulo accesos clientes)
// ═══════════════════════════════════════════════════════════════

const COOKIE_SESION_CLIENTE = 'ht_cliente_sesion';
const SESION_CLIENTE_MS = 30 * 24 * 60 * 60 * 1000;   // 30 días
const SESION_ADMIN_MS = 30 * 24 * 60 * 60 * 1000;     // 30 días

// Cookie "Secure" siempre en producción (HTTPS de Netlify). En entorno
// local (netlify dev -> CONTEXT=dev) se omite Secure para permitir
// pruebas en http://localhost SIN debilitar la configuración de producción.
const esEntornoLocal = () => process.env.CONTEXT === 'dev';

const construirCookieSesion = (token, maxAgeSegundos) => {
    const partes = [
        COOKIE_SESION_CLIENTE + '=' + token,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        'Max-Age=' + maxAgeSegundos
    ];
    if (!esEntornoLocal()) partes.push('Secure');
    return partes.join('; ');
};

const cookieSesionActiva = (token) => construirCookieSesion(token, 30 * 24 * 60 * 60);
const cookieSesionRevocada = () => construirCookieSesion('', 0);

const parsearCookies = (header) => {
    const out = {};
    if (!header) return out;
    String(header).split(';').forEach((parte) => {
        const i = parte.indexOf('=');
        if (i > -1) {
            try {
                out[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
            } catch (e) {
                out[parte.slice(0, i).trim()] = parte.slice(i + 1).trim();
            }
        }
    });
    return out;
};

const obtenerTokenCookie = (event) => {
    const cookies = parsearCookies(event && event.headers && (event.headers.cookie || event.headers.Cookie));
    return cookies[COOKIE_SESION_CLIENTE] || '';
};

// Solo hash en Supabase; el token en claro nunca se persiste ni se loguea
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const generarTokenSesion = () => crypto.randomBytes(32).toString('hex');

// ── scrypt para contraseñas de clientes ────────────────────────
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

const generarHashPassword = (contrasena) => {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(contrasena), salt, SCRYPT_KEYLEN, {
        N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P
    });
    return 'scrypt$' + SCRYPT_N + '$' + SCRYPT_R + '$' + SCRYPT_P + '$' +
        salt.toString('base64') + '$' + hash.toString('base64');
};

const verificarHashPassword = (contrasena, hashAlmacenado) => {
    try {
        const partes = String(hashAlmacenado || '').split('$');
        if (partes.length !== 6 || partes[0] !== 'scrypt') return false;
        const n = parseInt(partes[1], 10);
        const r = parseInt(partes[2], 10);
        const p = parseInt(partes[3], 10);
        const salt = Buffer.from(partes[4], 'base64');
        const hashEsperado = Buffer.from(partes[5], 'base64');
        const hashCalculado = crypto.scryptSync(String(contrasena), salt, hashEsperado.length, {
            N: n, r: r, p: p
        });
        return crypto.timingSafeEqual(hashCalculado, hashEsperado);
    } catch (e) {
        return false;
    }
};

// ── Generador de contraseñas seguras (crypto) ───────────────────
// 16+ caracteres con al menos una mayúscula, una minúscula, un
// número y un carácter especial. Sin caracteres ambiguos
// (0/O/1/l/I). La contraseña nunca se almacena ni se loguea:
// solo su hash scrypt.
const PW_MAYUS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PW_MINUS = 'abcdefghijkmnpqrstuvwxyz';
const PW_DIGITOS = '23456789';
const PW_ESPECIALES = '!@#$%*+=?';

const generarPasswordSegura = (longitud = 16) => {
    const len = Math.max(16, Number(longitud) || 16);
    const rnd = (max) => crypto.randomBytes(4).readUInt32BE(0) % max;
    const grupos = [PW_MAYUS, PW_MINUS, PW_DIGITOS, PW_ESPECIALES];
    const todos = PW_MAYUS + PW_MINUS + PW_DIGITOS + PW_ESPECIALES;
    const chars = grupos.map((g) => g[rnd(g.length)]);
    while (chars.length < len) chars.push(todos[rnd(todos.length)]);
    // Fisher-Yates con bytes aleatorios criptográficos
    for (let i = chars.length - 1; i > 0; i--) {
        const j = rnd(i + 1);
        const tmp = chars[i];
        chars[i] = chars[j];
        chars[j] = tmp;
    }
    return chars.join('');
};

// Registro de accesos vía RPC. Nunca interrumpe el flujo: los errores
// quedan solo en logs del servidor (sin datos sensibles).
async function registrarAccesoClienteSeguro(supabase, { id, tipo, exitoso, motivo }) {
    try {
        const { error } = await supabase.rpc('registrar_acceso_cliente', {
            p_cliente_id: id,
            p_tipo: tipo,
            p_exitoso: !!exitoso,
            p_motivo: motivo || ''
        });
        if (error) {
            console.error('Registro de acceso no almacenado (el flujo continúa):', error.message || error);
        }
    } catch (err) {
        console.error('Registro de acceso no almacenado (el flujo continúa):', (err && err.message) || err);
    }
}

// Campos sensibles de clientes que NO deben salir en respuestas
// genéricas (contraseña legada, hash de contraseña, hash de sesión,
// expiración e historial de accesos). Las contraseñas de los clientes
// ya no se consultan ni se precargan en ningún formulario: para
// entregar credenciales se usa la acción reset_password_cliente.
const CAMPOS_SENSIBLES_CLIENTE = [
    'password',
    'password_hash',
    'session_token_hash',
    'session_expira_en',
    'accesos_historial'
];

const limpiarCliente = (fila) => {
    if (!fila) return fila;
    const copia = Object.assign({}, fila);
    CAMPOS_SENSIBLES_CLIENTE.forEach((campo) => {
        delete copia[campo];
    });
    return copia;
};

// Valida el token de sesión administrativa (emitido por la acción
// 'login') contra la tabla sesiones_usuarios (sesiones múltiples: una
// por navegador/dispositivo). El rol se comprueba aquí, no en el
// navegador. opts.requireAdministrador exige rol 'administrador'.
// Devuelve { admin } o { error } con la respuesta lista para retornar.
// Además registra la ACTIVIDAD del usuario: si pasaron 30 minutos o
// más desde su ultimo_acceso, lo actualiza sin bloquear la respuesta
// (fire-and-forget; un fallo no afecta la operación en curso).
const ACTIVIDAD_ADMIN_INTERVALO_MS = 30 * 60 * 1000;

async function validarSesionAdmin(supabase, payload, opts = {}) {
    const tokenAdmin = normalizeText(payload.session_token);
    if (!tokenAdmin) {
        return { error: jsonResponse(403, { ok: false, error: 'No autorizado: se requiere sesión administrativa' }) };
    }

    // La sesión se busca por token_hash en la tabla de sesiones;
    // los datos del usuario se resuelven con la fila relacionada.
    const { data: filasSes, error: errSes } = await supabase
        .from('sesiones_usuarios')
        .select('id, expira_en, usuarios (id, email, nombre, rol, ultimo_acceso)')
        .eq('token_hash', hashToken(tokenAdmin))
        .limit(1);
    if (errSes) {
        return { error: jsonResponse(500, { ok: false, error: 'No se pudo validar la sesión administrativa', detail: errSes.message }) };
    }

    const sesRow = Array.isArray(filasSes) ? filasSes[0] : null;
    const adminRow = sesRow && sesRow.usuarios && sesRow.usuarios.id ? sesRow.usuarios : null;
    if (!adminRow) {
        return { error: jsonResponse(403, { ok: false, error: 'No autorizado' }) };
    }

    const expiraAdmin = sesRow.expira_en ? new Date(sesRow.expira_en) : null;
    if (!expiraAdmin || expiraAdmin.getTime() <= Date.now()) {
        // Vencida: limpiar la fila para no dejar residuos
        supabase
            .from('sesiones_usuarios')
            .delete()
            .eq('id', sesRow.id)
            .then(() => {})
            .catch(() => {});
        return { error: jsonResponse(403, { ok: false, error: 'Sesión administrativa vencida' }) };
    }

    if (opts.requireAdministrador && String(adminRow.rol || '').trim().toLowerCase() !== 'administrador') {
        return { error: jsonResponse(403, { ok: false, error: 'Solo el rol administrador puede realizar esta operación' }) };
    }

    // Registro de actividad (máximo 1 escritura cada 30 min por usuario)
    const ultimoAcceso = adminRow.ultimo_acceso ? new Date(adminRow.ultimo_acceso).getTime() : 0;
    if (Date.now() - ultimoAcceso >= ACTIVIDAD_ADMIN_INTERVALO_MS) {
        supabase
            .from('usuarios')
            .update({ ultimo_acceso: new Date().toISOString() })
            .eq('id', adminRow.id)
            .then(() => {})
            .catch(() => {});
    }

    return { admin: adminRow };
}

// Trae TODAS las filas de una tabla en bloques de 1000.
// Supabase/PostgREST limita cada request a max_rows (1000 por defecto),
// por lo que .range(0, 9999) NO devuelve más de 1000 filas y silencia datos.
async function fetchAll(supabase, table, select, orderBy = 'id') {
    const out = [];
    const page = 1000;
    for (let from = 0; ; from += page) {
        const { data, error } = await supabase
            .from(table)
            .select(select)
            .order(orderBy, { ascending: true })
            .range(from, from + page - 1);
        if (error) throw new Error(`fetchAll(${table}): ${error.message}`);
        out.push(...(data || []));
        if (!data || data.length < page) break;
    }
    return out;
}

// Igual que fetchAll pero con filtro .in('proceso_id', ids) opcional
// (usado por el dashboard con joins a ensayos_acreditados/procesos_acreditados)
async function fetchAllDetalle(supabase, select, procesoIds = null) {
    const out = [];
    const page = 1000;
    for (let from = 0; ; from += page) {
        let q = supabase.from('detalle_procesos_ac').select(select);
        if (procesoIds && procesoIds.length) q = q.in('proceso_id', procesoIds);
        const { data, error } = await q
            .order('id', { ascending: true })
            .range(from, from + page - 1);
        if (error) throw new Error(`fetchAllDetalle: ${error.message}`);
        out.push(...(data || []));
        if (!data || data.length < page) break;
    }
    return out;
}

// Consulta con filtros arbitrarios paginada en bloques de 1000.
// buildQuery() debe CREAR la consulta completa cada vez (sin .range/.limit).
async function fetchAllPaged(buildQuery) {
    const out = [];
    const page = 1000;
    for (let from = 0; ; from += page) {
        const { data, error } = await buildQuery().range(from, from + page - 1);
        if (error) throw new Error(error.message);
        out.push(...(data || []));
        if (!data || data.length < page) break;
    }
    return out;
}

exports.handler = async (event) => {
    // 1. Manejo de seguridad CORS
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, headers: jsonHeaders, body: '' };
    }

    // 2. Inicialización de Supabase con Service Role Key
    const supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_KEY
    );

    // 3. Procesamiento de la petición POST
    if (event.httpMethod === 'POST') {
        try {
            const payload = JSON.parse(event.body || '{}');
            // console.log('ACTION RECIBIDA:', payload.action);

            // Login para usuarios internos (admin/técnicos).
            // Contraseñas con hash scrypt; los usuarios legacy (contraseña
            // en texto plano) se migran en diferido al primer login
            // exitoso, sin bloquear su acceso.
            if (payload.action === 'login') {
                const emailUsu = String(payload.email || '').trim();
                const passwordUsu = String(payload.password || '');

                if (!emailUsu || !passwordUsu) {
                    return jsonResponse(401, { ok: false, error: 'Credenciales inválidas' });
                }

                const { data: filasUsu, error: errUsu } = await supabase
                    .from('usuarios')
                    .select('id, email, nombre, rol, password, password_hash')
                    .eq('email', emailUsu)
                    .limit(1);

                if (errUsu) {
                    console.error('Login interno no pudo consultar usuarios:', errUsu.message || errUsu);
                    return jsonResponse(500, { ok: false, error: 'Error al validar credenciales' });
                }

                const usuRow = Array.isArray(filasUsu) ? filasUsu[0] : null;
                if (!usuRow || !usuRow.id || !usuRow.email) {
                    return jsonResponse(401, { ok: false, error: 'Credenciales inválidas' });
                }

                // 1) Con password_hash -> verificación scrypt.
                // 2) Sin hash -> comparación temporal contra la columna heredada.
                let passwordValida = false;
                if (usuRow.password_hash) {
                    passwordValida = verificarHashPassword(passwordUsu, usuRow.password_hash);
                } else {
                    passwordValida = passwordUsu !== '' && String(usuRow.password || '') === passwordUsu;
                }

                if (!passwordValida) {
                    return jsonResponse(401, { ok: false, error: 'Credenciales inválidas' });
                }

                // Migración diferida a scrypt: generar hash y limpiar la
                // contraseña heredada. Si falla, el login continúa.
                if (!usuRow.password_hash) {
                    const { error: errHash } = await supabase
                        .from('usuarios')
                        .update({ password_hash: generarHashPassword(passwordUsu), password: '' })
                        .eq('id', usuRow.id);
                    if (errHash) {
                        console.error('Migración de contraseña interna diferida (el login continúa):', errHash.message || errHash);
                    }
                }

                const data = { id: usuRow.id, email: usuRow.email, nombre: usuRow.nombre, rol: usuRow.rol };

                // Token de sesión administrativa INDEPENDIENTE (30 días).
                // Sesiones MÚLTIPLES: cada login crea una fila nueva en
                // sesiones_usuarios, así iniciar sesión en un navegador
                // NO invalida la sesión de los demás. Solo se guarda el
                // hash SHA-256 del token; el update registra la fecha/
                // hora real del último acceso (columna ultimo_acceso).
                let sessionToken = null;
                try {
                    sessionToken = generarTokenSesion();
                    const { error: errTok } = await supabase
                        .from('sesiones_usuarios')
                        .insert({
                            usuario_id: data.id,
                            token_hash: hashToken(sessionToken),
                            expira_en: new Date(Date.now() + SESION_ADMIN_MS).toISOString()
                        });
                    if (errTok) {
                        console.error('Token administrativo no generado (el login continúa):', errTok.message || errTok);
                        sessionToken = null;
                    }
                } catch (errTok) {
                    console.error('Token administrativo no generado (el login continúa):', (errTok && errTok.message) || errTok);
                    sessionToken = null;
                }
                if (sessionToken) {
                    supabase
                        .from('usuarios')
                        .update({ ultimo_acceso: new Date().toISOString() })
                        .eq('id', data.id)
                        .then(() => {})
                        .catch(() => {});
                }

                return jsonResponse(200, { ok: true, user: data, session_token: sessionToken });
            }

            // Login para clientes (tabla `clientes`) con sesión persistente
            // de 30 días (cookie HttpOnly) y migración progresiva a scrypt.
            if (payload.action === 'login_cliente') {
                const email = normalizeText(payload.email).toLowerCase();
                const password = normalizeText(payload.password);

                // Traer el cliente por email. Las contraseñas se verifican aquí
                // en el backend: hash scrypt si existe, columna heredada si no.
                const { data, error } = await supabase
                    .from('clientes')
                    .select('*')
                    .ilike('email', email)
                    .limit(1);

                if (error) {
                    return jsonResponse(500, {
                        ok: false,
                        error: 'No se pudo consultar la tabla clientes',
                        detail: error.message
                    });
                }

                const clientRow = Array.isArray(data) ? data[0] : null;
                if (!clientRow || !clientRow.id || !clientRow.email) {
                    // Correo desconocido: no hay fila, no se registra intento
                    return jsonResponse(401, { ok: false, error: 'Credenciales de cliente inválidas' });
                }

                // 1) Con password_hash -> verificación scrypt.
                // 2) Sin hash -> comparación temporal contra la columna heredada.
                let passwordValida = false;
                if (clientRow.password_hash) {
                    passwordValida = verificarHashPassword(password, clientRow.password_hash);
                } else {
                    passwordValida = password !== '' && normalizeText(clientRow.password) === password;
                }

                if (!passwordValida) {
                    // Login fallido: se registra vía RPC (no modifica ultimo_acceso)
                    await registrarAccesoClienteSeguro(supabase, {
                        id: clientRow.id, tipo: 'login', exitoso: false, motivo: 'Credenciales inválidas'
                    });
                    return jsonResponse(401, { ok: false, error: 'Credenciales de cliente inválidas' });
                }

                // Migración progresiva a scrypt: generar hash y limpiar la
                // contraseña heredada. Si falla, NO se borra la heredada ni
                // se bloquea al cliente (el login continúa).
                if (!clientRow.password_hash) {
                    const nuevoHash = generarHashPassword(password);
                    const { error: errHash } = await supabase
                        .from('clientes')
                        .update({ password_hash: nuevoHash, password: '' })
                        .eq('id', clientRow.id);
                    if (errHash) {
                        console.error('Migración de contraseña diferida (el login continúa):', errHash.message || errHash);
                        await supabase
                            .from('clientes')
                            .update({ password_hash: nuevoHash })
                            .eq('id', clientRow.id);
                    }
                }

                // Login exitoso: contadores/historial vía RPC (dedupe incluido)
                await registrarAccesoClienteSeguro(supabase, {
                    id: clientRow.id, tipo: 'login', exitoso: true
                });

                // Sesión persistente de 30 días: token aleatorio en cookie
                // HttpOnly. Sesiones MÚLTIPLES: cada login inserta una fila
                // en sesiones_clientes, así iniciar sesión en otro navegador
                // NO invalida la sesión de los demás. En Supabase solo el
                // hash SHA-256 y la expiración.
                let headersSesion = {};
                const tokenSesion = generarTokenSesion();
                const { error: errSesion } = await supabase
                    .from('sesiones_clientes')
                    .insert({
                        cliente_id: clientRow.id,
                        token_hash: hashToken(tokenSesion),
                        expira_en: new Date(Date.now() + SESION_CLIENTE_MS).toISOString()
                    });
                if (errSesion) {
                    console.error('Sesión de cliente no creada (el login continúa):', errSesion.message || errSesion);
                } else {
                    headersSesion = { 'Set-Cookie': cookieSesionActiva(tokenSesion) };
                }

                // Normalizar respuesta para el cliente (igual que antes)
                const user = {
                    id: clientRow.id || clientRow.client_id || Date.now(),
                    email: pickFirstValue(clientRow, ['email', 'correo', 'correo_electronico']),
                    name: pickFirstValue(clientRow, ['nombre', 'nombre_completo', 'contacto', 'representante', 'nombre_empresa']) || email,
                    company: pickFirstValue(clientRow, ['nombre_empresa', 'empresa', 'razon_social', 'razón_social']) || null
                };

                return jsonResponse(200, { ok: true, user, tipo: 'cliente' }, headersSesion);
            }

            if (payload.action === 'get_cliente_profile') {
                const email = normalizeText(payload.email).toLowerCase();
                if (!email) {
                    return jsonResponse(400, { ok: false, error: 'Se requiere el correo del cliente' });
                }
                const { data, error } = await supabase
                    .from('clientes')
                    .select('*')
                    .ilike('email', email)
                    .limit(1);
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo consultar el perfil', detail: error.message });
                }
                const row = Array.isArray(data) ? data[0] : null;
                if (!row) {
                    return jsonResponse(404, { ok: false, error: 'Cliente no encontrado' });
                }
                const profile = {
                    id: row.id || row.client_id || null,
                    email: pickFirstValue(row, ['email', 'correo', 'correo_electronico']),
                    name: pickFirstValue(row, ['nombre', 'nombre_completo', 'contacto', 'representante']) || null,
                    company: pickFirstValue(row, ['nombre_empresa', 'empresa', 'razon_social', 'razón_social']) || null,
                    phone: pickFirstValue(row, ['telefono', 'teléfono', 'phone', 'celular', 'movil']) || null,
                    address: pickFirstValue(row, ['direccion', 'dirección', 'address']) || null,
                    nit: pickFirstValue(row, ['nit', 'NIT', 'documento', 'ruc']) || null,
                    contact: pickFirstValue(row, ['contacto_principal', 'contacto', 'representante', 'nombre_completo']) || null,
                    created_at: row.created_at || row.fecha_registro || row.fecha_creacion || null
                };
                return jsonResponse(200, { ok: true, profile });
            }

            // Obtener nombre del usuario desde tabla usuarios
            if (payload.action === 'get_user_nombre') {
                const email = normalizeText(payload.email).toLowerCase();
                
                const { data, error } = await supabase
                    .from('usuarios')
                    .select('nombre')
                    .ilike('email', email)
                    .single();

                if (error || !data) {
                    return jsonResponse(404, { ok: false, error: 'Usuario no encontrado' });
                }

                return jsonResponse(200, { ok: true, nombre: data.nombre || '' });
            }

            if (payload.action === 'get_usuarios') {
                const { data, error } = await supabase
                    .from('usuarios')
                    .select('id, nombre, rol')
                    .order('nombre', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener usuarios', detail: error.message });
                }

                return jsonResponse(200, { ok: true, usuarios: data || [] });
            }

            // Obtener todos los usuarios con campos completos para el panel
            // de administración (requiere sesión interna). Nunca devuelve
            // contraseñas ni hashes: solo el indicador seguro 'protegida'.
            if (payload.action === 'get_all_usuarios') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const { data, error } = await supabase
                    .from('usuarios')
                    .select('*')
                    .order('nombre', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener usuarios', detail: error.message });
                }

                const usuarios = (data || []).map(u => ({
                    id: u.id,
                    nombre: u.nombre || '',
                    email: u.email || '',
                    rol: u.rol || 'usuario',
                    estado: u.estado || u.activo !== undefined ? (u.activo === false ? 'inactivo' : 'activo') : 'activo',
                    telefono: u.telefono || u.teléfono || u.phone || u.celular || '',
                    documento: u.documento || u.cedula || u.cc || u.identificacion || '',
                    area: u.area || u.departamento || u.department || '',
                    ultimo_acceso: u.ultimo_acceso || u.last_login || u.ultimo_inicio || '',
                    fecha_registro: u.fecha_registro || u.created_at || u.fecha_creacion || '',
                    avatar: u.avatar || u.foto || u.photo || u.imagen || '',
                    protegida: !!u.password_hash
                }));

                return jsonResponse(200, { ok: true, usuarios });
            }

            // Actualizar estado de un usuario
            if (payload.action === 'update_usuario_status') {
                const userId = payload.id;
                const newStatus = normalizeText(payload.estado).toLowerCase();

                if (!userId || !newStatus) {
                    return jsonResponse(400, { ok: false, error: 'Se requiere id y estado' });
                }

                const { data, error } = await supabase
                    .from('usuarios')
                    .update({ estado: newStatus, activo: newStatus === 'activo' })
                    .eq('id', userId)
                    .select('id, nombre, estado');

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar usuario', detail: error.message });
                }

                return jsonResponse(200, { ok: true, usuario: data?.[0] || null });
            }

            // ═══════════════════════════════════════════════════════════
            // CRUD Y RESTABLECIMIENTO DE USUARIOS INTERNOS
            // Todas exigen rol EXACTO 'administrador'. Las contraseñas
            // SOLO se guardan como hash scrypt y nunca se devuelven,
            // salvo la generada por restablecimiento/creación automática,
            // que se entrega UNA sola vez en la respuesta.
            // ═══════════════════════════════════════════════════════════

            // Crear usuario interno
            if (payload.action === 'add_usuario') {
                const vAdmin = await validarSesionAdmin(supabase, payload, { requireAdministrador: true });
                if (vAdmin.error) return vAdmin.error;

                const { nombre, email, password, rol, area, telefono, documento } = payload;

                if (!nombre || !email || !rol) {
                    return jsonResponse(400, { ok: false, error: 'Nombre, correo y rol son requeridos' });
                }

                // Contraseña: si el administrador la escribe, se usa; si no,
                // el backend genera una segura que se muestra una sola vez.
                const passwordFinal = (password && String(password).trim())
                    ? String(password).trim()
                    : generarPasswordSegura(16);
                const passwordGenerada = !(password && String(password).trim());

                const { data, error } = await supabase
                    .from('usuarios')
                    .insert([{
                        nombre: String(nombre).trim(),
                        email: String(email).trim().toLowerCase(),
                        password_hash: generarHashPassword(passwordFinal),
                        password: '',
                        rol: String(rol).trim(),
                        area: area || '',
                        telefono: telefono || '',
                        documento: documento || '',
                        estado: 'activo',
                        activo: true
                    }])
                    .select('id, nombre, email, rol, estado');

                if (error) {
                    if (error.message.includes('duplicate')) {
                        return jsonResponse(409, { ok: false, error: 'El email ya existe' });
                    }
                    return jsonResponse(500, { ok: false, error: 'Error al crear usuario', detail: error.message });
                }

                const respuesta = { ok: true, usuario: data?.[0] || null, password_generada: passwordGenerada };
                if (passwordGenerada) respuesta.password_nueva = passwordFinal;
                return jsonResponse(200, respuesta);
            }

            // Actualizar usuario interno
            if (payload.action === 'update_usuario') {
                const vAdmin = await validarSesionAdmin(supabase, payload, { requireAdministrador: true });
                if (vAdmin.error) return vAdmin.error;

                const { id, nombre, email, password, rol, area, telefono, documento, estado } = payload;

                if (!id || !nombre || !email || !rol) {
                    return jsonResponse(400, { ok: false, error: 'Id, nombre, correo y rol son requeridos' });
                }

                const baseUpdate = {
                    nombre: String(nombre).trim(),
                    email: String(email).trim().toLowerCase(),
                    rol: String(rol).trim()
                };
                // area/telefono/documento solo se actualizan si el cliente
                // los envía; si no llegan se conservan los valores actuales
                // (la UI ya no muestra esos campos).
                if (area !== undefined) baseUpdate.area = area || '';
                if (telefono !== undefined) baseUpdate.telefono = telefono || '';
                if (documento !== undefined) baseUpdate.documento = documento || '';
                if (estado) {
                    baseUpdate.estado = normalizeText(estado).toLowerCase();
                    baseUpdate.activo = baseUpdate.estado === 'activo';
                }
                if (password && String(password).trim()) {
                    // Contraseña modificada: solo hash scrypt; se limpia la heredada
                    if (String(password).trim().length < 8) {
                        return jsonResponse(400, { ok: false, error: 'La nueva contraseña debe tener al menos 8 caracteres' });
                    }
                    baseUpdate.password_hash = generarHashPassword(String(password).trim());
                    baseUpdate.password = '';
                }

                const { data, error } = await supabase
                    .from('usuarios')
                    .update(baseUpdate)
                    .eq('id', id)
                    .select('id, nombre, email, rol, estado');

                if (error) {
                    if (error.message.includes('duplicate')) {
                        return jsonResponse(409, { ok: false, error: 'El email ya existe' });
                    }
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar usuario', detail: error.message });
                }

                return jsonResponse(200, { ok: true, usuario: data?.[0] || null });
            }

            // Eliminar usuario interno (no permite eliminarse a sí mismo)
            if (payload.action === 'delete_usuario') {
                const vAdmin = await validarSesionAdmin(supabase, payload, { requireAdministrador: true });
                if (vAdmin.error) return vAdmin.error;

                const { id } = payload;
                if (!id) {
                    return jsonResponse(400, { ok: false, error: 'Id de usuario requerido' });
                }
                if (String(id) === String(vAdmin.admin.id)) {
                    return jsonResponse(400, { ok: false, error: 'No puedes eliminar tu propia cuenta de administrador' });
                }

                const { error } = await supabase
                    .from('usuarios')
                    .delete()
                    .eq('id', id);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al eliminar usuario', detail: error.message });
                }

                return jsonResponse(200, { ok: true, message: 'Usuario eliminado exitosamente' });
            }

            // Restablecer contraseña de un usuario interno (genera nueva
            // segura y PERMANENTE, muestra una sola vez, revoca su sesión).
            if (payload.action === 'reset_password_usuario') {
                const vAdmin = await validarSesionAdmin(supabase, payload, { requireAdministrador: true });
                if (vAdmin.error) return vAdmin.error;

                const { id } = payload;
                if (!id) {
                    return jsonResponse(400, { ok: false, error: 'Id de usuario requerido' });
                }

                const { data: filasUsuT, error: errUsuT } = await supabase
                    .from('usuarios')
                    .select('id, email, nombre')
                    .eq('id', id)
                    .limit(1);
                if (errUsuT) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo consultar el usuario', detail: errUsuT.message });
                }

                const usuT = Array.isArray(filasUsuT) ? filasUsuT[0] : null;
                if (!usuT || !usuT.id) {
                    return jsonResponse(404, { ok: false, error: 'Usuario no encontrado' });
                }

                const nuevaPassword = generarPasswordSegura(16);

                // Restablecer contraseña revoca TODAS las sesiones del
                // usuario (todos los dispositivos) por seguridad.
                const { error: errUpdUsu } = await supabase
                    .from('usuarios')
                    .update({
                        password_hash: generarHashPassword(nuevaPassword),
                        password: ''
                    })
                    .eq('id', id);
                if (errUpdUsu) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo restablecer la contraseña', detail: errUpdUsu.message });
                }
                await supabase
                    .from('sesiones_usuarios')
                    .delete()
                    .eq('usuario_id', id);

                return jsonResponse(200, {
                    ok: true,
                    password_nueva: nuevaPassword,
                    usuario: { id: usuT.id, email: usuT.email, nombre: usuT.nombre }
                });
            }

            // Obtener lista de clientes (requiere sesión interna).
            // Nunca devuelve contraseñas ni hashes: solo un indicador
            // seguro 'protegida' para mostrar el estado en el panel.
            if (payload.action === 'get_clientes') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const { data, error } = await supabase
                    .from('clientes')
                    .select('*')
                    .order('created_at', { ascending: false });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener clientes', detail: error.message });
                }

                return jsonResponse(200, { ok: true, clientes: (data || []).map((row) => {
                    const copia = limpiarCliente(row);
                    copia.protegida = !!(row && row.password_hash);
                    return copia;
                }) });
            }

            // Obtener cliente por nombre (para buscar NIT)
            if (payload.action === 'get_cliente_by_nombre') {
                const nombre = normalizeText(payload.nombre || '');
                if (!nombre) return jsonResponse(400, { ok: false, error: 'nombre requerido' });

                const { data, error } = await supabase
                    .from('clientes')
                    .select('*')
                    .ilike('nombre_empresa', `%${nombre}%`)
                    .limit(1);

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                if (!data || data.length === 0) return jsonResponse(200, { ok: false, error: 'Cliente no encontrado' });

                return jsonResponse(200, { ok: true, cliente: limpiarCliente(data[0]) });
            }

            // Obtener lista de ensayos acreditados
            if (payload.action === 'get_ensayos_acreditados') {
                const { data, error } = await supabase
                    .from('ensayos_acreditados')
                    .select('*')
                    .order('id', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener ensayos acreditados', detail: error.message });
                }

                return jsonResponse(200, {
                    ok: true,
                    items: data || [],
                    ensayos_acreditados: data || []
                });
            }

            // Crear nuevo ensayo acreditado
            if (payload.action === 'add_ensayo_acreditado') {
                const item = payload.item || {};
                const nombre = normalizeText(item.nombre);
                const categoria = normalizeText(item.categoria);

                if (!nombre || !categoria) {
                    return jsonResponse(400, { ok: false, error: 'nombre y categoria son requeridos' });
                }

                const insertData = {
                    nombre,
                    categoria,
                    descripcion: normalizeText(item.descripcion),
                    disponible: item.disponible !== undefined ? Boolean(item.disponible) : true
                };

                const candidates = [
                    insertData,
                    { nombre, categoria, descripcion: normalizeText(item.descripcion) },
                    { nombre, categoria }
                ];

                let lastError = null;
                for (const candidate of candidates) {
                    const { data, error } = await supabase
                        .from('ensayos_acreditados')
                        .insert([candidate])
                        .select()
                        .limit(1);

                    if (!error) {
                        return jsonResponse(200, { ok: true, item: Array.isArray(data) ? data[0] : data });
                    }

                    lastError = error;
                }

                return jsonResponse(500, { ok: false, error: 'Error al crear ensayo acreditado', detail: lastError?.message });
            }

            // Obtener procesos acreditados con filtros básicos
            if (payload.action === 'get_procesos_acreditados') {
                const { estado, cliente, tipo, month, date, search, limit, offset, caso_activo: activo } = payload;

                // buildQuery crea la consulta con los filtros (sin paginación);
                // fetchAllPaged la recorre en bloques de 1000 para no cortar filas
                const buildQuery = () => {
                    let query = supabase
                        .from('procesos_acreditados')
                        // Sin firmas base64 (~33 MB): ya se borraban antes de responder
                        .select('id,numero_proceso,cliente,estado,fecha_recepcion,fecha_entrega_cliente,fecha_finalizado,created_at,caso_activo,n_informe,informe_a_nombre_de,facturar_a_nombre_de,fecha_ejecucion,n_remision,responsable_marcacion,lpdp_cliente_recepcion,lpdp_cliente_entrega');

                    // filtro por activo (boolean)
                    if (activo !== undefined && activo !== null && activo !== '') {
                        query = query.eq('caso_activo', Boolean(activo));
                    }

                    // filtros sencillos
                    if (estado) {
                        // coincidencia parcial, case-insensitive
                        query = query.ilike('estado', `%${String(estado).trim()}%`);
                    }

                    if (cliente) {
                        query = query.ilike('cliente', `%${String(cliente).trim()}%`);
                    } else if (tipo) {
                        query = query.ilike('tipo', `%${String(tipo).trim()}%`);
                    }

                    if (month) {
                        // esperar formato YYYY-MM y filtrar por rango real sobre la columna date
                        const m = String(month).trim();
                        if (/^\d{4}-\d{2}$/.test(m)) {
                            const [year, monthIndex] = m.split('-').map(Number);
                            const startDate = new Date(Date.UTC(year, monthIndex - 1, 1));
                            const endDate = new Date(Date.UTC(year, monthIndex, 1));
                            const startIso = startDate.toISOString().slice(0, 10);
                            const endIso = endDate.toISOString().slice(0, 10);

                            query = query.gte('fecha_recepcion', startIso).lt('fecha_recepcion', endIso);
                        }
                    }

                    if (date) {
                        const exactDate = String(date).trim();
                        if (/^\d{4}-\d{2}-\d{2}$/.test(exactDate)) {
                            query = query.eq('fecha_recepcion', exactDate);
                        }
                    }

                    if (search) {
                        const s = String(search).trim();
                        // Buscar en varias columnas comunes (usar numero_proceso)
                        const orCond = `numero_proceso.ilike.%${s}%,cliente.ilike.%${s}%,n_informe.ilike.%${s}%`;
                        query = query.or(orCond);
                    }

                    // ordenar por fecha_recepcion desc por defecto
                    return query.order('fecha_recepcion', { ascending: false });
                };

                let data;
                if (limit || offset) {
                    // el cliente pidió una página: una sola consulta acotada
                    let query = buildQuery();
                    if (limit) {
                        query = query.limit(Number(limit) || 100);
                    }
                    if (offset) {
                        const o = Number(offset) || 0;
                        query = query.range(o, (o + (Number(limit) || 99)));
                    }
                    const { data: page, error } = await query;
                    if (error) {
                        return jsonResponse(500, { ok: false, error: 'Error al consultar procesos_acreditados', detail: error.message });
                    }
                    data = page;
                } else {
                    // sin limit/offset: traer TODO paginado (PostgREST corta en 1000 filas
                    // y al superarlas la lista de casos quedaba incompleta)
                    try {
                        data = await fetchAllPaged(buildQuery);
                    } catch (e) {
                        return jsonResponse(500, { ok: false, error: 'Error al consultar procesos_acreditados', detail: e.message });
                    }
                }

                // Obtener conteo de items por proceso desde detalle_procesos_ac y marcaciones_ac
                const procesos = data || [];
                const ids = procesos.map(p => p.id).filter(Boolean);
                let conteosDetalle = {};
                let conteosMarc = {};
                if (ids.length > 0) {
                    // fetchAll paginado: sin .range() PostgREST corta en 1000 filas
                    const [resDetalle, resMarc] = await Promise.all([
                        fetchAll(supabase, 'detalle_procesos_ac', 'proceso_id, id'),
                        fetchAll(supabase, 'marcaciones_ac', 'proceso_id, elemento')
                    ]);
                    // Contar filas desde detalle_procesos_ac (items reales)
                    (resDetalle || []).forEach(d => {
                        const pid = String(d.proceso_id).trim();
                        if (!conteosDetalle[pid]) conteosDetalle[pid] = 0;
                        conteosDetalle[pid]++;
                    });
                    // Contar elementos distintos desde marcaciones_ac
                    (resMarc || []).forEach(m => {
                        const pid = String(m.proceso_id).trim();
                        if (!conteosMarc[pid]) conteosMarc[pid] = new Set();
                        if (m.elemento) conteosMarc[pid].add(m.elemento.trim());
                    });
                }
                procesos.forEach(p => {
                    const pid = String(p.id).trim();
                    const desdeDetalle = conteosDetalle[pid] || 0;
                    const desdeMarc = conteosMarc[pid] ? conteosMarc[pid].size : 0;
                    p.total_items = Math.max(desdeDetalle, desdeMarc);
                    delete p.firma_cliente_recepcion;
                    delete p.firma_cliente_entrega;
                });

                return jsonResponse(200, { ok: true, procesos });
            }

            // Obtener SOLO los números de proceso ocupados (~2.5 KB vs ~1 MB de get_procesos_acreditados)
            // Se usa en refreshDbUnavailableReceptionNumbers() para calcular números disponibles.
            if (payload.action === 'get_numeros_recepcion_ocupados') {
                try {
                    const { data: rpcResult, error: rpcError } = await supabase
                        .rpc('get_numeros_recepcion_ocupados');
                    if (rpcError) {
                        // Fallback: si la RPC no existe, hacer select ligero (paginado con
                        // fetchAll: al llegar a 1000 procesos quedarían números sin registrar
                        // y se podrían crear recepciones duplicadas)
                        let rows;
                        try {
                            rows = await fetchAll(supabase, 'procesos_acreditados', 'numero_proceso');
                        } catch (e) {
                            return jsonResponse(500, { ok: false, error: 'Error obteniendo números ocupados', detail: e.message });
                        }
                        const nums = (rows || []).map(r => String(r.numero_proceso || '').trim()).filter(Boolean);
                        return jsonResponse(200, { ok: true, numeros: nums });
                    }
                    const nums = (rpcResult || []).map(r => String(r.numero_proceso || r || '').trim()).filter(Boolean);
                    return jsonResponse(200, { ok: true, numeros: nums });
                } catch (e) {
                    return jsonResponse(500, { ok: false, error: 'Error obteniendo números ocupados', detail: e.message });
                }
            }

            // Eliminar proceso por numero_proceso
            if (payload.action === 'delete_proceso') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || payload.id);
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                const { error } = await supabase
                    .from('procesos_acreditados')
                    .delete()
                    .eq('numero_proceso', numero);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al eliminar proceso', detail: error.message });
                }

                // También eliminar de borradores si existe
                try {
                    const { data: allDrafts } = await supabase
                        .from('borradores')
                        .select('id, datos');
                    if (Array.isArray(allDrafts)) {
                        for (const row of allDrafts) {
                            const drafts = Array.isArray(row.datos) ? row.datos : [];
                            const filtered = drafts.filter(d => {
                                const key = d.cotizacion || d.quoteNumber || d.numero_proceso || '';
                                return key !== numero;
                            });
                            if (filtered.length !== drafts.length) {
                                await supabase
                                    .from('borradores')
                                    .update({ datos: filtered, updated_at: new Date().toISOString() })
                                    .eq('id', row.id);
                            }
                        }
                    }
                } catch (e) {
                    console.warn('Error eliminando borrador asociado:', e);
                }

                return jsonResponse(200, { ok: true, message: 'Proceso eliminado' });
            }

            // Actualizar estado de un proceso
            if (payload.action === 'update_proceso_status') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || payload.id);
                const estado = normalizeText(payload.estado || payload.status || payload.new_status);
                const fechaEntrega = payload.fecha_entrega_cliente || payload.fecha_entrega || null;
                const fechaFinalizado = payload.fecha_finalizado || null;
                const payloadActivo = payload.caso_activo;
                if (!numero || !estado) return jsonResponse(400, { ok: false, error: 'numero_proceso y estado son requeridos' });

                // Resolver variantes de formato del número (R260173 ⇄ R26 0173) como get_proceso
                const numeroVariants = new Set([numero]);
                const numeroSinEspacios = numero.replace(/\s+/g, '');
                const mNumero = numeroSinEspacios.match(/^(R\d{2})(\d+)$/);
                if (mNumero) {
                    numeroVariants.add(mNumero[1] + ' ' + mNumero[2]);
                    numeroVariants.add(mNumero[1] + mNumero[2]);
                }
                let numeroAlmacenado = null;
                const { data: filasNum, error: errNum } = await supabase
                    .from('procesos_acreditados')
                    .select('numero_proceso')
                    .in('numero_proceso', Array.from(numeroVariants))
                    .limit(1);
                if (!errNum && filasNum && filasNum.length > 0) {
                    numeroAlmacenado = filasNum[0].numero_proceso;
                }
                if (!numeroAlmacenado) {
                    return jsonResponse(404, { ok: false, error: 'Proceso no encontrado', numero_proceso: numero });
                }

                let lastError = null;
                for (const estadoCandidate of buildStatusCandidates(estado)) {
                    const updateData = { estado: estadoCandidate };
                    if (fechaEntrega) updateData.fecha_entrega_cliente = fechaEntrega;
                    if (fechaFinalizado) updateData.fecha_finalizado = fechaFinalizado;
                    // Si el frontend envía activo explícitamente, usarlo; si no, deducir del estado
                    if (payloadActivo !== undefined) {
                        updateData.caso_activo = Boolean(payloadActivo);
                    } else if (estadoCandidate === 'finalizado') {
                        updateData.caso_activo = false;
                    }
                    if (payload.firma_cliente_entrega) updateData.firma_cliente_entrega = payload.firma_cliente_entrega;
                    const { data, error } = await supabase
                        .from('procesos_acreditados')
                        .update(updateData)
                        .eq('numero_proceso', numeroAlmacenado)
                        .select()
                        .limit(1);

                    if (!error) {
                        // 0 filas actualizadas: no reportar éxito falso
                        if (!data || data.length === 0) {
                            return jsonResponse(404, { ok: false, error: 'Proceso no encontrado para actualizar', numero_proceso: numeroAlmacenado });
                        }
                        return jsonResponse(200, { ok: true, proceso: data[0] });
                    }

                    lastError = error;
                }

                return jsonResponse(500, { ok: false, error: 'Error al actualizar estado', detail: lastError?.message });
            }

            // Obtener un único proceso por numero_proceso
            if (payload.action === 'get_proceso') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || payload.id || payload.search);
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                // Buscar exacto primero
                let { data, error } = await supabase
                    .from('procesos_acreditados')
                    .select('*')
                    .eq('numero_proceso', numero)
                    .limit(1);

                // Si no encontró, intentar variantes comunes de formato
                if ((!data || data.length === 0) && !error) {
                    const sinEspacios = numero.replace(/\s+/g, '');
                    const variants = new Set();
                    // R260173 → R26 0173 (espacio después de los 2 primeros dígitos del año)
                    const m = sinEspacios.match(/^(R\d{2})(\d+)$/);
                    if (m) {
                        variants.add(m[1] + ' ' + m[2]);
                        variants.add(m[1] + m[2]);
                    }
                    // Buscar cada variante
                    for (const v of variants) {
                        if (v === numero) continue;
                        const { data: d2, error: e2 } = await supabase
                            .from('procesos_acreditados')
                            .select('*')
                            .eq('numero_proceso', v)
                            .limit(1);
                        if (!e2 && d2 && d2.length > 0) {
                            data = d2;
                            break;
                        }
                    }
                }

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar proceso', detail: error.message });
                }

                const proceso = Array.isArray(data) ? data[0] : data;
                if (!proceso) {
                    return jsonResponse(404, { ok: false, error: 'Proceso no encontrado' });
                }

                return jsonResponse(200, { ok: true, proceso });
            }

            // Actualizar cualquier campo de un proceso
            if (payload.action === 'update_proceso') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || payload.id);
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                // Permitir actualizar solo campos autorizados
                const allowed = ['numero_proceso','cliente','estado','fecha_recepcion','fecha_entrega_cliente','fecha_finalizado','caso_activo','informe_a_nombre_de','facturar_a_nombre_de','fecha_ejecucion','n_remision','responsable_marcacion','firma_cliente_recepcion','firma_cliente_entrega'];
                const updateData = {};
                for (const key of allowed) {
                    if (payload[key] !== undefined) updateData[key] = payload[key];
                }

                // Si el frontend envía el nuevo número por separado, usarlo como valor a actualizar
                if (payload.numero_proceso_nuevo !== undefined && payload.numero_proceso_nuevo !== null && String(payload.numero_proceso_nuevo).trim() !== '') {
                    updateData.numero_proceso = normalizeText(payload.numero_proceso_nuevo);
                }

                // Convertir cadenas vacías a null en columnas de tipo fecha
                const dateFields = ['fecha_recepcion','fecha_entrega_cliente','fecha_finalizado','fecha_ejecucion'];
                for (const df of dateFields) {
                    if (df in updateData && updateData[df] === '') {
                        updateData[df] = null;
                    }
                }

                // n_informe no se actualiza en edición porque la columna solo admite DEFAULT
                if (updateData.n_informe !== undefined) {
                    delete updateData.n_informe;
                }

                if (Object.keys(updateData).length === 0) return jsonResponse(400, { ok: false, error: 'No hay campos válidos para actualizar' });

                // Si incluye estado, intentar normalizar y probar candidatos primero
                if (updateData.estado !== undefined) {
                    let lastError = null;
                    for (const estadoCandidate of buildStatusCandidates(updateData.estado)) {
                        const attemptData = { ...updateData, estado: estadoCandidate };
                        const { data, error } = await supabase
                            .from('procesos_acreditados')
                            .update(attemptData)
                            .eq('numero_proceso', numero)
                            .select()
                            .limit(1);

                        if (!error) {
                            return jsonResponse(200, { ok: true, proceso: Array.isArray(data) ? data[0] : data });
                        }

                        lastError = error;
                    }

                    return jsonResponse(500, { ok: false, error: 'Error al actualizar proceso', detail: lastError?.message });
                }

                // Intentar actualizar; si falla por columna inexistente, eliminar esa clave y reintentar
                let attemptUpdateData = { ...updateData };
                let lastError = null;
                while (Object.keys(attemptUpdateData).length > 0) {
                    const { data, error } = await supabase
                        .from('procesos_acreditados')
                        .update(attemptUpdateData)
                        .eq('numero_proceso', numero)
                        .select()
                        .limit(1);

                    if (!error) {
                        return jsonResponse(200, { ok: true, proceso: Array.isArray(data) ? data[0] : data });
                    }

                    lastError = error;

                    const msg = String(error.message || error || '').toLowerCase();
                    // detectar nombre de columna faltante en varios formatos
                    const missingCols = [];
                    const m1 = msg.match(/could not find the '([^']+)' column/);
                    if (m1) missingCols.push(m1[1]);
                    const m2 = msg.match(/column\s+\"?([^\"\s]+)\"?\s+does not exist/);
                    if (m2) missingCols.push(m2[1]);
                    const m3 = msg.match(/column\s+\"?([^\"\s]+)\"?\s+can only be updated to default/);
                    if (m3) missingCols.push(m3[1]);

                    if (missingCols.length === 0) break;

                    // eliminar columnas faltantes del payload y reintentar
                    missingCols.forEach(col => {
                        if (attemptUpdateData.hasOwnProperty(col)) delete attemptUpdateData[col];
                        // también intentar variantes con guiones/underscores
                        if (attemptUpdateData.hasOwnProperty(col.replace(/-/g, '_'))) delete attemptUpdateData[col.replace(/-/g, '_')];
                    });
                }

                return jsonResponse(500, { ok: false, error: 'Error al actualizar proceso', detail: lastError?.message });
            }

            // Agregar nuevo proceso
            if (payload.action === 'add_proceso') {
                const insert = payload.insert || {};
                if (!insert.numero_proceso) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                const baseInsert = { ...insert };
                if (baseInsert.caso_activo === undefined) baseInsert.caso_activo = true;
                // Incluir firmas si se envían en el payload
                if (payload.firma_cliente_recepcion) baseInsert.firma_cliente_recepcion = payload.firma_cliente_recepcion;
                if (payload.firma_cliente_entrega) baseInsert.firma_cliente_entrega = payload.firma_cliente_entrega;

                // Función para intentar insertar, quitando columnas faltantes y reintentando
                async function attemptInsertWithRetry(data) {
                    let attemptData = { ...data };
                    let lastError = null;
                    while (Object.keys(attemptData).length > 0) {
                        const { data: result, error } = await supabase
                            .from('procesos_acreditados')
                            .insert([attemptData])
                            .select()
                            .limit(1);

                        if (!error) {
                            return { ok: true, proceso: Array.isArray(result) ? result[0] : result };
                        }

                        lastError = error;
                        const msg = String(error.message || error || '').toLowerCase();
                        const missingCols = [];
                        const m1 = msg.match(/could not find the '([^']+)' column/);
                        if (m1) missingCols.push(m1[1]);
                        const m2 = msg.match(/column\s+\"?([^\"\s]+)\"?\s+does not exist/);
                        if (m2) missingCols.push(m2[1]);

                        if (missingCols.length === 0) break;

                        missingCols.forEach(col => {
                            delete attemptData[col];
                            delete attemptData[col.replace(/-/g, '_')];
                        });
                    }
                    return { ok: false, error: lastError?.message || 'Error al crear proceso' };
                }

                // Si el estado viene con valor, intentar normalizar probando candidatos
                if (baseInsert.estado) {
                    for (const estadoCandidate of buildStatusCandidates(insert.estado)) {
                        const attemptInsert = { ...baseInsert, estado: estadoCandidate };
                        const result = await attemptInsertWithRetry(attemptInsert);
                        if (result.ok) return jsonResponse(200, result);
                    }
                    return jsonResponse(500, { ok: false, error: 'Error al crear proceso' });
                }

                const result = await attemptInsertWithRetry(baseInsert);
                return jsonResponse(result.ok ? 200 : 500, result);
            }

            // Agregar nuevo cliente (requiere sesión interna)
            if (payload.action === 'add_cliente') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const { nombre_empresa, nit, email, password, telefono, direccion, contacto_principal } = payload;

                if (!nombre_empresa || !nit || !email) {
                    return jsonResponse(400, { ok: false, error: 'Faltan campos requeridos' });
                }

                // Contraseña del cliente:
                //  - Si el administrador la escribe en el formulario, se usa.
                //  - Si no llega (alta desde Recepción), el backend genera una
                //    aleatoria criptográficamente segura y PERMANENTE, que
                //    nunca se devuelve ni se muestra: el administrador la
                //    entregará al cliente con reset_password_cliente.
                // En ambos casos SOLO se almacena el hash scrypt.
                const passwordFinal = (password && String(password).trim())
                    ? String(password).trim()
                    : generarPasswordSegura(16);

                // Se almacena SOLO como hash scrypt. `password` queda vacío
                // como placeholder por si la columna es obligatoria.
                const baseInsert = {
                    nombre_empresa: nombre_empresa.trim(),
                    email: email.trim().toLowerCase(),
                    password_hash: generarHashPassword(passwordFinal),
                    password: '',
                    telefono: telefono || '',
                    direccion: direccion || '',
                    contacto_principal: contacto_principal || ''
                };

                const insertCandidates = [
                    { ...baseInsert, nit: nit.trim() },
                    { ...baseInsert, nit_empresa: nit.trim() }
                ];

                let data = null;
                let error = null;
                for (const candidate of insertCandidates) {
                    const result = await supabase
                        .from('clientes')
                        .insert([candidate])
                        .select('*');

                    data = result.data;
                    error = result.error;

                    if (!error) {
                        break;
                    }

                    const msg = String(error.message || '').toLowerCase();
                    const missingNitColumn = msg.includes("'nit' column") || msg.includes('column "nit" does not exist');
                    if (!missingNitColumn && candidate.nit !== undefined) {
                        break;
                    }
                }

                if (error) {
                    if (error.message.includes('duplicate')) {
                        return jsonResponse(409, { ok: false, error: 'El email ya existe' });
                    }
                    return jsonResponse(500, { ok: false, error: 'Error al crear cliente', detail: error.message });
                }

                // Respuesta sin datos sensibles (sin password ni hash)
                return jsonResponse(200, { ok: true, cliente: limpiarCliente(data[0]) });
            }

            // Actualizar cliente (requiere sesión interna)
            if (payload.action === 'update_cliente') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const { id, nombre_empresa, nit, email, password, telefono, direccion, contacto_principal } = payload;

                if (!id || !nombre_empresa || !nit || !email) {
                    return jsonResponse(400, { ok: false, error: 'Faltan campos requeridos' });
                }

                const baseUpdate = {
                    nombre_empresa: nombre_empresa.trim(),
                    email: email.trim().toLowerCase(),
                    telefono: telefono || '',
                    direccion: direccion || '',
                    contacto_principal: contacto_principal || ''
                };
                if (password && password.trim()) {
                    // Contraseña modificada: solo hash scrypt; se limpia la heredada
                    baseUpdate.password_hash = generarHashPassword(password);
                    baseUpdate.password = '';
                }

                const updateCandidates = [
                    { ...baseUpdate, nit: nit.trim() },
                    { ...baseUpdate, nit_empresa: nit.trim() }
                ];

                let data = null;
                let error = null;
                for (const candidate of updateCandidates) {
                    const result = await supabase
                        .from('clientes')
                        .update(candidate)
                        .eq('id', id)
                        .select('*');

                    data = result.data;
                    error = result.error;

                    if (!error) {
                        break;
                    }

                    const msg = String(error.message || '').toLowerCase();
                    const missingNitColumn = msg.includes("'nit' column") || msg.includes('column "nit" does not exist');
                    if (!missingNitColumn && candidate.nit !== undefined) {
                        break;
                    }
                }

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar cliente', detail: error.message });
                }

                // Respuesta sin datos sensibles (sin password ni hash)
                return jsonResponse(200, { ok: true, cliente: limpiarCliente(data[0]) });
            }

            // Eliminar cliente (requiere sesión interna)
            if (payload.action === 'delete_cliente') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const { id } = payload;

                if (!id) {
                    return jsonResponse(400, { ok: false, error: 'ID de cliente requerido' });
                }

                const { error } = await supabase
                    .from('clientes')
                    .delete()
                    .eq('id', id);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al eliminar cliente', detail: error.message });
                }

                return jsonResponse(200, { ok: true, message: 'Cliente eliminado exitosamente' });
            }

            // Restablecer contraseña de un cliente (SOLO rol administrador).
            // Genera una nueva contraseña segura y PERMANENTE (sin
            // vencimiento ni cambio obligatorio), guarda únicamente el hash
            // scrypt y revoca las sesiones activas de ese cliente. La
            // contraseña se devuelve UNA sola vez en esta respuesta: nunca
            // se persiste en texto plano, ni se loguea, ni queda en historial.
            if (payload.action === 'reset_password_cliente') {
                const vAdmin = await validarSesionAdmin(supabase, payload, { requireAdministrador: true });
                if (vAdmin.error) return vAdmin.error;

                const { id } = payload;
                if (!id) {
                    return jsonResponse(400, { ok: false, error: 'ID de cliente requerido' });
                }

                const { data: filasCli, error: errCli } = await supabase
                    .from('clientes')
                    .select('id, email, nombre_empresa')
                    .eq('id', id)
                    .limit(1);
                if (errCli) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo consultar el cliente', detail: errCli.message });
                }

                const cliente = Array.isArray(filasCli) ? filasCli[0] : null;
                if (!cliente || !cliente.id) {
                    return jsonResponse(404, { ok: false, error: 'Cliente no encontrado' });
                }

                const nuevaPassword = generarPasswordSegura(16);

                // Restablecer contraseña revoca TODAS las sesiones del
                // cliente (todos los dispositivos) por seguridad.
                const { error: errUpd } = await supabase
                    .from('clientes')
                    .update({
                        password_hash: generarHashPassword(nuevaPassword),
                        password: ''
                    })
                    .eq('id', id);
                if (errUpd) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo restablecer la contraseña', detail: errUpd.message });
                }
                await supabase
                    .from('sesiones_clientes')
                    .delete()
                    .eq('cliente_id', id);

                // Auditoría: evento password_reset sin secretos
                // (motivo = identificación del administrador).
                await registrarAccesoClienteSeguro(supabase, {
                    id: cliente.id,
                    tipo: 'password_reset',
                    exitoso: true,
                    motivo: 'Administrador: ' + (vAdmin.admin.email || vAdmin.admin.nombre || 'desconocido')
                });

                return jsonResponse(200, {
                    ok: true,
                    password_nueva: nuevaPassword,
                    cliente: {
                        id: cliente.id,
                        email: cliente.email,
                        nombre_empresa: cliente.nombre_empresa
                    }
                });
            }

            // ============================================
            // SESIONES Y ACCESOS DE CLIENTES
            // ============================================

            // Valida la cookie de sesión del portal (30 días).
            // No acepta identidad por body: solo la cookie HttpOnly.
            // Sesiones múltiples: se busca en sesiones_clientes.
            if (payload.action === 'validar_sesion_cliente') {
                const token = obtenerTokenCookie(event);
                if (!token) {
                    return jsonResponse(401, { ok: false, error: 'Sin sesión activa' });
                }

                const { data: filas, error: errSesion } = await supabase
                    .from('sesiones_clientes')
                    .select('id, expira_en, clientes (id, email, nombre_empresa, contacto_principal)')
                    .eq('token_hash', hashToken(token))
                    .limit(1);
                if (errSesion) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo validar la sesión', detail: errSesion.message });
                }

                const sesFila = Array.isArray(filas) ? filas[0] : null;
                const fila = sesFila && sesFila.clientes && sesFila.clientes.id ? sesFila.clientes : null;
                if (!fila) {
                    return jsonResponse(401, { ok: false, error: 'Sesión inválida o revocada' });
                }

                const expira = sesFila.expira_en ? new Date(sesFila.expira_en) : null;
                if (!expira || expira.getTime() <= Date.now()) {
                    // Vencida: limpiar la fila para no dejar residuos
                    await supabase
                        .from('sesiones_clientes')
                        .delete()
                        .eq('id', sesFila.id);
                    return jsonResponse(401, { ok: false, error: 'Sesión vencida' });
                }

                return jsonResponse(200, {
                    ok: true,
                    cliente: {
                        id: fila.id,
                        email: fila.email,
                        name: fila.contacto_principal || fila.nombre_empresa || fila.email,
                        company: fila.nombre_empresa || fila.email
                    }
                });
            }

            // Registra visita al portal. Identifica al cliente EXCLUSIVAMENTE
            // por la cookie; el deduplicado de 30 minutos lo aplica la RPC
            // (referencia: último acceso exitoso, login o visita).
            if (payload.action === 'registrar_visita_cliente') {
                const token = obtenerTokenCookie(event);
                if (!token) {
                    return jsonResponse(401, { ok: false, error: 'Sin sesión activa' });
                }

                const { data: filas, error: errSesion } = await supabase
                    .from('sesiones_clientes')
                    .select('id, expira_en, clientes (id)')
                    .eq('token_hash', hashToken(token))
                    .limit(1);
                if (errSesion) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo validar la sesión', detail: errSesion.message });
                }

                const sesFila = Array.isArray(filas) ? filas[0] : null;
                const fila = sesFila && sesFila.clientes && sesFila.clientes.id ? sesFila.clientes : null;
                if (!fila) {
                    return jsonResponse(401, { ok: false, error: 'Sesión inválida o revocada' });
                }

                const expira = sesFila.expira_en ? new Date(sesFila.expira_en) : null;
                if (!expira || expira.getTime() <= Date.now()) {
                    return jsonResponse(401, { ok: false, error: 'Sesión vencida' });
                }

                await registrarAccesoClienteSeguro(supabase, {
                    id: fila.id, tipo: 'visita', exitoso: true
                });
                return jsonResponse(200, { ok: true });
            }

            // Cierra la sesión del portal: revoca SOLO la sesión del
            // dispositivo actual (sesiones múltiples) y expira la cookie.
            // Responde ok aunque la sesión ya estuviera vencida.
            if (payload.action === 'logout_cliente') {
                const token = obtenerTokenCookie(event);
                if (token) {
                    const { error: errRev } = await supabase
                        .from('sesiones_clientes')
                        .delete()
                        .eq('token_hash', hashToken(token));
                    if (errRev) {
                        console.error('No se pudo revocar la sesión del cliente:', errRev.message || errRev);
                    }
                }
                return jsonResponse(200, { ok: true }, { 'Set-Cookie': cookieSesionRevocada() });
            }

            // Estadísticas de accesos para el panel administrativo.
            // Exige token administrativo vigente y rol EXACTO 'administrador'.
            if (payload.action === 'get_accesos_clientes') {
                const tokenAdmin = normalizeText(payload.session_token);
                if (!tokenAdmin) {
                    return jsonResponse(403, { ok: false, error: 'No autorizado' });
                }

                const { data: filasSes, error: errSes } = await supabase
                    .from('sesiones_usuarios')
                    .select('id, expira_en, usuarios (id, email, nombre, rol)')
                    .eq('token_hash', hashToken(tokenAdmin))
                    .limit(1);
                if (errSes) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo validar la sesión administrativa', detail: errSes.message });
                }

                const sesRow = Array.isArray(filasSes) ? filasSes[0] : null;
                const adminRow = sesRow && sesRow.usuarios && sesRow.usuarios.id ? sesRow.usuarios : null;
                if (!adminRow) {
                    return jsonResponse(403, { ok: false, error: 'No autorizado' });
                }

                const expiraAdmin = sesRow.expira_en ? new Date(sesRow.expira_en) : null;
                if (!expiraAdmin || expiraAdmin.getTime() <= Date.now()) {
                    supabase
                        .from('sesiones_usuarios')
                        .delete()
                        .eq('id', sesRow.id)
                        .then(() => {})
                        .catch(() => {});
                    return jsonResponse(403, { ok: false, error: 'Sesión administrativa vencida' });
                }

                // El rol se comprueba en la base de datos, no en el navegador
                if (String(adminRow.rol || '').trim().toLowerCase() !== 'administrador') {
                    return jsonResponse(403, { ok: false, error: 'Solo el rol administrador puede consultar los accesos de clientes' });
                }

                const { data: clientesData, error: errCli } = await supabase
                    .from('clientes')
                    .select('id, email, nombre_empresa, ultimo_acceso, total_ingresos, total_logins, total_visitas, total_fallidos, accesos_historial')
                    .order('ultimo_acceso', { ascending: false, nullsFirst: false });
                if (errCli) {
                    return jsonResponse(500, { ok: false, error: 'No se pudo consultar los accesos', detail: errCli.message });
                }

                const clientesLista = (clientesData || []).map((c) => ({
                    id: c.id,
                    email: c.email,
                    empresa: c.nombre_empresa || c.email,
                    ultimo_acceso: c.ultimo_acceso || null,
                    total_ingresos: c.total_ingresos || 0,
                    total_logins: c.total_logins || 0,
                    total_visitas: c.total_visitas || 0,
                    total_fallidos: c.total_fallidos || 0
                }));

                // Historial aplanado para la tabla del panel
                const historial = [];
                (clientesData || []).forEach((c) => {
                    let eventos = c.accesos_historial;
                    if (!Array.isArray(eventos)) eventos = [];
                    eventos.forEach((ev) => {
                        if (!ev || typeof ev !== 'object') return;
                        historial.push({
                            fecha_acceso: ev.fecha || null,
                            email: c.email,
                            empresa: c.nombre_empresa || c.email,
                            tipo: ev.tipo || '',
                            exitoso: !!ev.exitoso,
                            motivo: ev.motivo || ''
                        });
                    });
                });
                historial.sort((a, b) => String(b.fecha_acceso || '').localeCompare(String(a.fecha_acceso || '')));

                return jsonResponse(200, { ok: true, clientes: clientesLista, historial });
            }

            // Cierra la sesión del panel: revoca SOLO la sesión del
            // dispositivo actual (sesiones múltiples); las demás
            // sesiones del mismo usuario permanecen activas.
            if (payload.action === 'revocar_sesion_usuario') {
                const tokenAdmin = normalizeText(payload.session_token);
                if (tokenAdmin) {
                    const { error: errRev } = await supabase
                        .from('sesiones_usuarios')
                        .delete()
                        .eq('token_hash', hashToken(tokenAdmin));
                    if (errRev) {
                        console.error('No se pudo revocar la sesión administrativa:', errRev.message || errRev);
                    }
                }
                return jsonResponse(200, { ok: true });
            }

            // ============================================
            // BORRADORES (Casos en Progreso) - Sync Server
            // ============================================

            if (payload.action === 'get_borradores') {
                const { data, error } = await supabase
                    .from('borradores')
                    .select('datos')
                    .order('created_at', { ascending: false });
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener borradores', detail: error.message });
                }
                // Unir todos los borradores de todos los usuarios
                const allDrafts = [];
                if (Array.isArray(data)) {
                    data.forEach(row => {
                        if (Array.isArray(row.datos)) {
                            row.datos.forEach(d => {
                                if (!allDrafts.some(x => JSON.stringify(x) === JSON.stringify(d))) {
                                    allDrafts.push(d);
                                }
                            });
                        }
                    });
                }
                return jsonResponse(200, { ok: true, data: allDrafts });
            }

            // Consulta ligera: obtener solo el timestamp del último borrador actualizado
            // Usado por autoSyncDrafts() para detectar cambios sin descargar datos completos
            if (payload.action === 'get_borradores_timestamp') {
                const { data, error } = await supabase
                    .from('borradores')
                    .select('updated_at')
                    .order('updated_at', { ascending: false })
                    .limit(1);
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener timestamp', detail: error.message });
                }
                const lastUpdated = (data && data[0] && data[0].updated_at) ? data[0].updated_at : null;
                return jsonResponse(200, { ok: true, last_updated: lastUpdated });
            }

            // ============================================================
            // BORRADORES — RESUMEN LIGERO (sin campos pesados)
            // ============================================================

            if (payload.action === 'get_borradores_resumen') {
                const { data, error } = await supabase.rpc('get_borradores_resumen');
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener resumen de borradores', detail: error.message });
                }
                return jsonResponse(200, { ok: true, data: data || [] });
            }

            // ============================================================
            // BORRADOR COMPLETO — por cotizacion
            // ============================================================

            if (payload.action === 'get_borrador_completo') {
                const cotizacion = payload.cotizacion;
                if (!cotizacion) {
                    return jsonResponse(400, { ok: false, error: 'cotizacion requerido' });
                }
                const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
                const inputNorm = norm(cotizacion);

                const { data: rows, error } = await supabase
                    .from('borradores')
                    .select('datos')
                    .eq('usuario_email', 'shared')
                    .limit(1);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al obtener borrador', detail: error.message });
                }

                const row = Array.isArray(rows) ? rows[0] : null;
                const drafts = row && Array.isArray(row.datos) ? row.datos : [];
                const draft = drafts.find(d => norm(d.cotizacion || d.quoteNumber) === inputNorm) || null;

                return jsonResponse(200, { ok: true, data: draft });
            }

            if (payload.action === 'save_borradores') {
                const usuarioEmail = 'shared';
                const drafts = payload.drafts;
                if (!Array.isArray(drafts)) {
                    return jsonResponse(400, { ok: false, error: 'drafts debe ser un array' });
                }
                const { data: existing } = await supabase
                    .from('borradores')
                    .select('id, datos')
                    .eq('usuario_email', usuarioEmail)
                    .limit(1);

                const row = Array.isArray(existing) ? existing[0] : null;
                const prevArr = (row && Array.isArray(row.datos)) ? row.datos : [];
                const normB = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
                // Protección anti-pérdida: un resumen local (_isSummaryOnly) o un borrador
                // sin elementos NUNCA debe reemplazar un borrador completo del servidor
                // (fue la causa de que se perdieran elementos de los casos).
                const merged = drafts.map(incoming => {
                    if (!incoming || typeof incoming !== 'object') return incoming;
                    const prev = prevArr.find(d => d && typeof d === 'object' &&
                        normB(d.cotizacion || d.quoteNumber) === normB(incoming.cotizacion || incoming.quoteNumber));
                    if (!prev) return incoming;
                    const incomingFull = Array.isArray(incoming.items);
                    const prevFull = Array.isArray(prev.items);
                    if (!incomingFull && prevFull) {
                        if (incoming._isSummaryOnly) {
                            return prev; // resumen: conservar el completo del servidor tal cual
                        }
                        // Borrador sin elementos pero con campos editados: conservar los
                        // elementos existentes y aplicar los campos nuevos
                        const enriched = { ...incoming, items: prev.items };
                        if (!enriched.savedRowsData && prev.savedRowsData) enriched.savedRowsData = prev.savedRowsData;
                        if (!enriched.signatureData && prev.signatureData) enriched.signatureData = prev.signatureData;
                        delete enriched._isSummaryOnly;
                        return enriched;
                    }
                    return incoming;
                });

                let result;
                if (row) {
                    result = await supabase
                        .from('borradores')
                        .update({ datos: merged, updated_at: new Date().toISOString() })
                        .eq('id', row.id)
                        .select('id');
                } else {
                    result = await supabase
                        .from('borradores')
                        .insert({ usuario_email: usuarioEmail, datos: merged })
                        .select('id');
                }
                if (result.error) {
                    return jsonResponse(500, { ok: false, error: 'Error al guardar borradores', detail: result.error.message });
                }

                // Guardar firmas del borrador activo en columnas dedicadas
                try {
                    if (Array.isArray(merged) && merged.length > 0) {
                        const currentDraft = merged.find(d => d.status !== 'entrega') || merged[merged.length - 1];
                        const firmaRec = currentDraft?.signatureData?.signatureCanvasRecepcion || null;
                        const firmaEnt = currentDraft?.signatureData?.signatureCanvasEntrega || null;
                        const firmaUpdate = {};
                        if (firmaRec) firmaUpdate.firma_cliente_recepcion = firmaRec;
                        if (firmaEnt) firmaUpdate.firma_cliente_entrega = firmaEnt;
                        if (Object.keys(firmaUpdate).length > 0 && row) {
                            await supabase.from('borradores').update(firmaUpdate).eq('id', row.id);
                        }
                    }
                } catch (e) { /* no bloquear por error de firma */ }

                return jsonResponse(200, { ok: true, message: 'Borradores guardados' });
            }

            // ============================================================
            // Guardar un solo borrador de forma atómica (RPC transaccional)
            // Compara timestamps para evitar que una versión antigua
            // sobrescriba una más nueva en el servidor.
            // ============================================================
            if (payload.action === 'save_borrador_individual') {
                const cotizacion = normalizeText(payload.cotizacion);
                const borrador = payload.borrador;
                if (!cotizacion || !borrador || typeof borrador !== 'object') {
                    return jsonResponse(400, { ok: false, error: 'cotizacion y borrador requeridos' });
                }
                // Protección anti-pérdida: si el borrador entrante NO trae elementos y el
                // servidor SÍ los tiene, no se permita que los borre (fue la causa de la
                // pérdida de elementos en los casos). Resumen → se conserva el completo.
                try {
                    const normI = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
                    const { data: rowsP } = await supabase
                        .from('borradores')
                        .select('datos')
                        .eq('usuario_email', 'shared')
                        .limit(1);
                    const arrP = (Array.isArray(rowsP) && rowsP[0] && Array.isArray(rowsP[0].datos)) ? rowsP[0].datos : [];
                    const prevP = arrP.find(d => d && typeof d === 'object' &&
                        normI(d.cotizacion || d.quoteNumber) === normI(cotizacion));
                    if (prevP && Array.isArray(prevP.items) && !Array.isArray(borrador.items)) {
                        if (borrador._isSummaryOnly) {
                            return jsonResponse(200, {
                                ok: true, saved: false, reason: 'server_full_kept',
                                detail: 'Se conservó el borrador completo del servidor (el envío era un resumen sin elementos)'
                            });
                        }
                        borrador.items = prevP.items;
                        if (!borrador.savedRowsData && prevP.savedRowsData) borrador.savedRowsData = prevP.savedRowsData;
                        if (!borrador.signatureData && prevP.signatureData) borrador.signatureData = prevP.signatureData;
                        delete borrador._isSummaryOnly;
                    }
                } catch (e) { /* si falla la verificación, continuar con el guardado normal */ }
                const { data: rpcResult, error: rpcError } = await supabase
                    .rpc('save_borrador_individual', {
                        p_cotizacion: cotizacion,
                        p_borrador: borrador
                    });
                if (rpcError) {
                    return jsonResponse(500, { ok: false, error: 'Error guardando borrador individual', detail: rpcError.message });
                }
                const result = typeof rpcResult === 'string' ? JSON.parse(rpcResult) : rpcResult;
                return jsonResponse(200, result);
            }

            // Guardar firmas de un borrador específico en columnas dedicadas
            if (payload.action === 'save_firma_borrador') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || '');
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                const firmaRec = payload.firma_cliente_recepcion || null;
                const firmaEnt = payload.firma_cliente_entrega || null;

                const { data: rows } = await supabase
                    .from('borradores')
                    .select('id, datos')
                    .eq('usuario_email', 'shared')
                    .limit(1);

                const row = Array.isArray(rows) ? rows[0] : null;
                if (!row) return jsonResponse(404, { ok: false, error: 'No hay borradores' });

                // Actualizar columnas dedicadas
                const firmaUpdate = {};
                if (firmaRec) firmaUpdate.firma_cliente_recepcion = firmaRec;
                if (firmaEnt) firmaUpdate.firma_cliente_entrega = firmaEnt;
                if (Object.keys(firmaUpdate).length > 0) {
                    await supabase.from('borradores').update(firmaUpdate).eq('id', row.id);
                }

                // Actualizar también signatureData dentro del JSON datos
                if (Array.isArray(row.datos)) {
                    const drafts = [...row.datos];
                    const idx = drafts.findIndex(d => d.cotizacion === numero || d.quoteNumber === numero);
                    if (idx !== -1) {
                        if (!drafts[idx].signatureData) drafts[idx].signatureData = {};
                        if (firmaRec) drafts[idx].signatureData.signatureCanvasRecepcion = firmaRec;
                        if (firmaEnt) drafts[idx].signatureData.signatureCanvasEntrega = firmaEnt;
                        await supabase.from('borradores').update({ datos: drafts, updated_at: new Date().toISOString() }).eq('id', row.id);
                    }
                }

                return jsonResponse(200, { ok: true });
            }

            // Obtener firmas de un borrador específico desde columnas dedicadas
            if (payload.action === 'get_firma_borrador') {
                const numero = normalizeText(payload.numero_proceso || payload.numero || '');
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });

                const { data: rows } = await supabase
                    .from('borradores')
                    .select('datos, firma_cliente_recepcion, firma_cliente_entrega')
                    .eq('usuario_email', 'shared')
                    .limit(1);

                const row = Array.isArray(rows) ? rows[0] : null;
                if (!row) return jsonResponse(200, { ok: true, firmaRecepcion: null, firmaEntrega: null });

                const drafts = Array.isArray(row.datos) ? row.datos : [];
                const draft = drafts.find(d => (d.cotizacion || d.quoteNumber || '') === numero);

                // Prioridad: columnas dedicadas > signatureData del JSON
                const firmaRecepcion = row.firma_cliente_recepcion
                    || draft?.signatureData?.signatureCanvasRecepcion
                    || null;
                const firmaEntrega = row.firma_cliente_entrega
                    || draft?.signatureData?.signatureCanvasEntrega
                    || null;

                return jsonResponse(200, { ok: true, firmaRecepcion, firmaEntrega });
            }

            if (payload.action === 'delete_borrador') {
                const cotizacion = normalizeText(payload.cotizacion);
                if (!cotizacion) {
                    return jsonResponse(400, { ok: false, error: 'Se requiere cotizacion' });
                }
                // Buscar en TODAS las filas de borradores
                const { data: allRows } = await supabase
                    .from('borradores')
                    .select('id, datos');
                if (!Array.isArray(allRows)) {
                    return jsonResponse(200, { ok: true, message: 'No hay borradores' });
                }
                for (const row of allRows) {
                    if (!Array.isArray(row.datos)) continue;
                    const filtered = row.datos.filter(d => String(d.cotizacion || d.quoteNumber || '') !== cotizacion);
                    if (filtered.length !== row.datos.length) {
                        await supabase
                            .from('borradores')
                            .update({ datos: filtered, updated_at: new Date().toISOString() })
                            .eq('id', row.id);
                    }
                }
                return jsonResponse(200, { ok: true, message: 'Borrador eliminado' });
            }

            // Guardar detalle del proceso (elementos recibidos en recepción)
            if (payload.action === 'add_detalle_proceso') {
                const detalle = payload.detalle || [];
                if (!Array.isArray(detalle) || detalle.length === 0) {
                    return jsonResponse(400, { ok: false, error: 'detalle debe ser un array no vacío' });
                }

                // Validar que cada registro tenga los campos requeridos
                for (const item of detalle) {
                    if (!item.proceso_id || !item.ensayo_id) {
                        return jsonResponse(400, { ok: false, error: 'proceso_id y ensayo_id son requeridos para cada item' });
                    }
                }

                const { data, error } = await supabase
                    .from('detalle_procesos_ac')
                    .insert(detalle)
                    .select();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al guardar detalle del proceso', detail: error.message });
                }

                return jsonResponse(200, { ok: true, detalle: data || [] });
            }

            // Obtener detalle de un proceso
            if (payload.action === 'get_detalle_proceso') {
                const procesoId = payload.proceso_id;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }

                const { data, error } = await supabase
                    .from('detalle_procesos_ac')
                    .select('*, ensayos_acreditados(nombre, categoria)')
                    .eq('proceso_id', procesoId)
                    .order('id', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar detalle del proceso', detail: error.message });
                }

                // Agrupar por ensayo_id (una fila por ensayo, no por marca)
                const ensayoMap = {};
                (data || []).forEach(d => {
                    const eid = d.ensayo_id || d.id;
                    if (!ensayoMap[eid]) {
                        ensayoMap[eid] = {
                            ensayo_id: eid,
                            ensayo_nombre: d.ensayos_acreditados?.nombre || d.ensayo_nombre || '',
                            ensayo_categoria: d.ensayos_acreditados?.categoria || d.ensayo_categoria || '',
                            cantidad: 0,
                            cantidad_entregada: 0,
                            marcas: [],
                            observaciones: ''
                        };
                    }
                    const entry = ensayoMap[eid];
                    entry.cantidad += d.cantidad || 0;
                    entry.cantidad_entregada = Math.max(entry.cantidad_entregada || 0, d.cantidad_entregada || 0);
                    if (d.marca) entry.marcas.push({ count: d.cantidad || 0, brand: d.marca });
                    if (d.observaciones && !entry.observaciones) entry.observaciones = d.observaciones;
                });

                const detalle = Object.values(ensayoMap);
                return jsonResponse(200, { ok: true, detalle });
            }

            // Eliminar detalle de proceso (para reemplazar con datos actualizados)
            if (payload.action === 'delete_detalle_proceso') {
                const procesoId = payload.proceso_id;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }
                const { error } = await supabase
                    .from('detalle_procesos_ac')
                    .delete()
                    .eq('proceso_id', procesoId);
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error eliminando detalle', detail: error.message });
                }
                return jsonResponse(200, { ok: true });
            }

            // Guardar unidades ensayables por grupo de elemento
            if (payload.action === 'update_unidades_ensayables') {
                const { proceso_id, ensayo_id, unidades } = payload;
                if (!proceso_id || !ensayo_id) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id y ensayo_id requeridos' });
                }
                const numUnidades = parseInt(unidades, 10) || 0;
                const { error } = await supabase
                    .from('detalle_procesos_ac')
                    .update({ unidades_ensayables: numUnidades })
                    .eq('proceso_id', proceso_id)
                    .eq('ensayo_id', ensayo_id);
                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error guardando ensayables', detail: error.message });
                }
                return jsonResponse(200, { ok: true });
            }

            // ── update_cantidad_entregada_batch: actualizar cantidades entregadas por ensayo ──
            // Actualiza cantidad_entregada en TODAS las filas (marcas) de cada ensayo del proceso.
            // El cliente agrega con MAX() por ensayo, por lo que asignar el mismo valor a todas
            // las filas garantiza que el total mostrado coincida con el valor guardado.
            if (payload.action === 'update_cantidad_entregada_batch') {
                const procesoId = payload.proceso_id;
                const items = payload.items;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }
                if (!Array.isArray(items) || items.length === 0) {
                    return jsonResponse(400, { ok: false, error: 'items debe ser un array no vacío' });
                }
                for (const it of items) {
                    if (it.ensayo_id === undefined || it.ensayo_id === null || it.ensayo_id === '') {
                        return jsonResponse(400, { ok: false, error: 'Cada item debe tener ensayo_id' });
                    }
                    const cant = parseInt(it.cantidad_entregada, 10);
                    if (isNaN(cant) || cant < 0) {
                        return jsonResponse(400, { ok: false, error: 'cantidad_entregada debe ser un entero >= 0' });
                    }
                }

                let updated = 0;
                const ensayosUpdated = [];
                const errores = [];
                for (const it of items) {
                    const { data, error } = await supabase
                        .from('detalle_procesos_ac')
                        .update({ cantidad_entregada: parseInt(it.cantidad_entregada, 10) })
                        .eq('proceso_id', procesoId)
                        .eq('ensayo_id', it.ensayo_id)
                        .select('id, ensayo_id');
                    if (error) errores.push(String(it.ensayo_id) + ': ' + error.message);
                    else if (Array.isArray(data) && data.length > 0) {
                        updated += data.length;
                        ensayosUpdated.push(it.ensayo_id);
                    }
                }

                if (errores.length > 0 && updated === 0) {
                    return jsonResponse(500, { ok: false, error: 'Error actualizando cantidades entregadas', detail: errores.join('; ') });
                }
                return jsonResponse(200, { ok: true, updated, ensayos: ensayosUpdated, warnings: errores.length ? errores : undefined });
            }

            // ── sync_detalle_proceso: UPSERT atómico via stored procedure ──
            // Delega toda la lógica a sync_detalle_proceso() en PostgreSQL:
            //   FASE 1: FOR UPDATE (bloqueo de filas)
            //   FASE 2: Consolidar duplicados existentes
            //   FASE 3: DELETE huérfanos
            //   FASE 4: INSERT ON CONFLICT DO UPDATE (upsert)
            //   FASE 5: Retornar estado final
            if (payload.action === 'sync_detalle_proceso') {
                const procesoId = payload.proceso_id;
                const newDetalle = payload.detalle || [];
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }
                if (!Array.isArray(newDetalle)) {
                    return jsonResponse(400, { ok: false, error: 'detalle debe ser un array' });
                }

                const { data, error } = await supabase.rpc('sync_detalle_proceso', {
                    p_proceso_id: procesoId,
                    p_detalle: newDetalle
                });

                if (error) {
                    console.error('[sync_detalle_proceso] RPC error:', error.message);
                    return jsonResponse(500, { ok: false, error: 'Error en sync', detail: error.message });
                }

                return jsonResponse(200, { ok: true, detalle: data || [], ops: { source: 'rpc' } });
            }

            // ── migrar_cantidad_entregada: Migración temporal ──
            // Actualiza cantidad_entregada en detalle_procesos_ac solo si actualmente es 0.
            if (payload.action === 'migrar_cantidad_entregada') {
                const { numero_proceso, ensayo_id, cantidad_entregada } = payload;

                if (!numero_proceso) {
                    return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });
                }
                if (!ensayo_id) {
                    return jsonResponse(400, { ok: false, error: 'ensayo_id requerido' });
                }
                const cantEnt = parseInt(cantidad_entregada) || 0;
                if (cantEnt < 0) {
                    return jsonResponse(400, { ok: false, error: 'cantidad_entregada debe ser >= 0' });
                }

                // Buscar proceso por numero_proceso
                const { data: procesoData, error: procErr } = await supabase
                    .from('procesos_acreditados')
                    .select('id')
                    .eq('numero_proceso', numero_proceso)
                    .limit(1);

                if (procErr) {
                    return jsonResponse(500, { ok: false, error: 'Error buscando proceso', detail: procErr.message });
                }
                const proceso = Array.isArray(procesoData) ? procesoData[0] : procesoData;
                if (!proceso) {
                    return jsonResponse(200, { ok: true, updated: false, reason: 'proceso_no_encontrado' });
                }

                // Actualizar solo si cantidad_entregada es 0 (no sobrescribir valores existentes)
                const { data: updateData, error: updateErr } = await supabase
                    .from('detalle_procesos_ac')
                    .update({ cantidad_entregada: cantEnt })
                    .eq('proceso_id', proceso.id)
                    .eq('ensayo_id', ensayo_id)
                    .eq('cantidad_entregada', 0)
                    .select('id');

                if (updateErr) {
                    return jsonResponse(500, { ok: false, error: 'Error actualizando', detail: updateErr.message });
                }

                const updatedCount = Array.isArray(updateData) ? updateData.length : 0;
                return jsonResponse(200, {
                    ok: true,
                    updated: updatedCount > 0,
                    updatedCount,
                    proceso_id: proceso.id,
                    ensayo_id,
                    cantidad_entregada: cantEnt
                });
            }

            // Obtener conteo de items por todos los procesos (para modal PDFs)
            if (payload.action === 'get_all_detalle_procesos') {
                // Contar desde ambas tablas y usar el mayor
                // fetchAll paginado: sin .range() PostgREST corta en 1000 filas y
                // faltaban items en la tabla Recibidos/Entregados (ej. R26 0439: 8 en vez de 18)
                const [resDetalle, resMarc] = await Promise.all([
                    fetchAllDetalle(supabase, 'proceso_id, id, ensayo_id, cantidad, cantidad_entregada, marca, observaciones, ensayos_acreditados(nombre, categoria)'),
                    fetchAll(supabase, 'marcaciones_ac', 'proceso_id, elemento')
                ]);

                const conteos = {};
                const detalleCompleto = {};

                // Agrupar por proceso_id → ensayo_id (una fila por ensayo, sumando cantidades de marcas)
                (resDetalle || []).forEach(d => {
                    const pid = String(d.proceso_id).trim();
                    const eid = d.ensayo_id || d.id;
                    if (!conteos[pid]) conteos[pid] = 0;
                    conteos[pid]++;

                    if (!detalleCompleto[pid]) detalleCompleto[pid] = {};
                    if (!detalleCompleto[pid][eid]) {
                        detalleCompleto[pid][eid] = {
                            ensayo_id: eid,
                            ensayo_nombre: d.ensayos_acreditados?.nombre || '',
                            ensayo_categoria: d.ensayos_acreditados?.categoria || '',
                            cantidad: 0,
                            cantidad_entregada: 0,
                            marcas: [],
                            observaciones: ''
                        };
                    }
                    const entry = detalleCompleto[pid][eid];
                    entry.cantidad += d.cantidad || 0;
                    entry.cantidad_entregada = Math.max(entry.cantidad_entregada || 0, d.cantidad_entregada || 0);
                    if (d.marca) entry.marcas.push({ count: d.cantidad || 0, brand: d.marca });
                    if (d.observaciones && !entry.observaciones) entry.observaciones = d.observaciones;
                });

                // Convertir a arrays para enviar al cliente
                const detalleArrays = {};
                for (const pid in detalleCompleto) {
                    detalleArrays[pid] = Object.values(detalleCompleto[pid]);
                }

                // Contar elementos distintos desde marcaciones_ac
                const marcPorProceso = {};
                (resMarc || []).forEach(m => {
                    const pid = String(m.proceso_id).trim();
                    if (!marcPorProceso[pid]) marcPorProceso[pid] = new Set();
                    if (m.elemento) marcPorProceso[pid].add(m.elemento.trim());
                });

                // Usar el mayor de ambos conteos
                for (const pid in marcPorProceso) {
                    const marcCount = marcPorProceso[pid].size;
                    if (!conteos[pid] || marcCount > conteos[pid]) {
                        conteos[pid] = marcCount;
                    }
                }

                return jsonResponse(200, { ok: true, conteos, detalleCompleto: detalleArrays });
            }

            // ── get_completitud_resumen: banderas ligeras de firmas/datos por proceso ──
            // Devuelve SOLO booleanos por numero_proceso (sin payloads de firmas base64):
            //   firmaRecepcion/firmaEntrega         → firma del cliente
            //   datosClienteRecepcion/Entrega       → nombre, cédula y cargo del firmante (FR-7.4.1)
            //   repHtRecepcion/repHtEntrega         → nombre y cargo del representante HIGH TEST
            // Fuente: procesos_acreditados (firmas) + borradores (datos del formulario).
            if (payload.action === 'get_completitud_resumen') {
                const norm = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
                const completo = (...vals) => vals.every(v => String(v === null || v === undefined ? '' : v).trim() !== '');
                const nuevoResumen = () => ({
                    firmaRecepcion: false,
                    firmaEntrega: false,
                    datosClienteRecepcion: false,
                    datosClienteEntrega: false,
                    repHtRecepcion: false,
                    repHtEntrega: false
                });

                // Consultas ligeras: solo numero_proceso (sin firmas base64).
                // neq('') excluye NULL y vacío → mismos booleanos que !!firma.
                const [resTodos, resRec, resEnt, resBorr] = await Promise.all([
                    supabase
                        .from('procesos_acreditados')
                        .select('numero_proceso'),
                    supabase
                        .from('procesos_acreditados')
                        .select('numero_proceso')
                        .neq('firma_cliente_recepcion', ''),
                    supabase
                        .from('procesos_acreditados')
                        .select('numero_proceso')
                        .neq('firma_cliente_entrega', ''),
                    supabase
                        .from('borradores')
                        .select('datos')
                        .eq('usuario_email', 'shared')
                        .limit(1)
                ]);

                const resumen = {};
                const advertencias = [];

                if (resTodos.error) {
                    advertencias.push('procesos: ' + resTodos.error.message);
                }
                if (resRec.error) {
                    advertencias.push('firmas recepción: ' + resRec.error.message);
                }
                if (resEnt.error) {
                    advertencias.push('firmas entrega: ' + resEnt.error.message);
                }

                // Entrada base (todas en false): el front distingue clave ausente
                // ("Datos no registrados") de clave presente con banderas en false
                (resTodos.data || []).forEach(p => {
                    const key = norm(p.numero_proceso);
                    if (!key) return;
                    resumen[key] = nuevoResumen();
                });

                (resRec.data || []).forEach(p => {
                    const key = norm(p.numero_proceso);
                    if (!key) return;
                    if (!resumen[key]) resumen[key] = nuevoResumen();
                    resumen[key].firmaRecepcion = true;
                });
                (resEnt.data || []).forEach(p => {
                    const key = norm(p.numero_proceso);
                    if (!key) return;
                    if (!resumen[key]) resumen[key] = nuevoResumen();
                    resumen[key].firmaEntrega = true;
                });

                if (resBorr.error) {
                    advertencias.push('borradores: ' + resBorr.error.message);
                } else {
                    const fila = Array.isArray(resBorr.data) && resBorr.data.length > 0 ? resBorr.data[0] : null;
                    const drafts = fila && Array.isArray(fila.datos) ? fila.datos : [];
                    drafts.forEach(d => {
                        if (!d || typeof d !== 'object') return;
                        const key = norm(d.cotizacion || d.quoteNumber || d.numero_proceso);
                        if (!key) return;
                        if (!resumen[key]) resumen[key] = nuevoResumen();
                        const e = resumen[key];
                        const sd = (d.signatureData && typeof d.signatureData === 'object') ? d.signatureData : {};

                        // Firmas del cliente (OR: lo que esté registrado cuenta)
                        e.firmaRecepcion = e.firmaRecepcion || !!(sd.signatureCanvasRecepcion || sd.signatureCanvas);
                        e.firmaEntrega = e.firmaEntrega || !!sd.signatureCanvasEntrega;

                        // Datos del cliente (firmante FR-7.4.1) — OR entre duplicados
                        e.datosClienteRecepcion = e.datosClienteRecepcion ||
                            completo(d.clienteRecepcionNombre, d.clienteRecepcionCedula, d.clienteRecepcionCargo);
                        e.datosClienteEntrega = e.datosClienteEntrega ||
                            completo(d.clienteEntregaNombre, d.clienteEntregaCedula, d.clienteEntregaCargo);

                        // Representante HIGH TEST
                        e.repHtRecepcion = e.repHtRecepcion || completo(d.highTestRecepcionNombre, d.highTestRecepcionCargo);
                        e.repHtEntrega = e.repHtEntrega || completo(d.highTestEntregaNombre, d.highTestEntregaCargo);
                    });
                }

                return jsonResponse(200, { ok: true, resumen, warnings: advertencias.length ? advertencias : undefined });
            }

            // ── Reconstruye un borrador completo (con items) desde la BD ──
            // Se usa cuando un caso NO tiene borrador, para que recepción de elementos
            // cargue los elementos en lugar de abrir el caso vacío.
            const construirBorradorInicial = async (numero) => {
                let proc = null;
                const { data: exRows, error: exErr } = await supabase
                    .from('procesos_acreditados')
                    .select('*')
                    .eq('numero_proceso', numero)
                    .limit(1);
                if (!exErr && Array.isArray(exRows) && exRows.length > 0) proc = exRows[0];
                if (!proc) {
                    const sinEspacios = numero.replace(/\s+/g, '');
                    const m = sinEspacios.match(/^(R\d{2})(\d+)$/);
                    const variants = m ? [m[1] + ' ' + m[2], m[1] + m[2]] : [];
                    for (const v of variants) {
                        if (v === numero) continue;
                        const { data: vr } = await supabase
                            .from('procesos_acreditados')
                            .select('*')
                            .eq('numero_proceso', v)
                            .limit(1);
                        if (Array.isArray(vr) && vr.length > 0) { proc = vr[0]; break; }
                    }
                }

                let detalle = [];
                if (proc && proc.id) {
                    const { data: det, error: detErr } = await supabase
                        .from('detalle_procesos_ac')
                        .select('ensayo_id, ensayo_nombre, cantidad, cantidad_entregada, marcas, observaciones')
                        .eq('proceso_id', proc.id);
                    if (!detErr && Array.isArray(det)) detalle = det;
                }

                // Misma estructura que reconstruirCasoDesdeBD()/openCompletedCase en recepción
                const items = detalle.map(d => {
                    const units = [];
                    let seq = 1;
                    const marcas = Array.isArray(d.marcas) ? d.marcas : [];
                    for (const mk of marcas) {
                        for (let i = 0; i < (mk.count || 0); i++) {
                            units.push({ sequence: seq++, brand: mk.brand || '', observations: d.observaciones || '', code: '' });
                        }
                    }
                    if (units.length === 0 && (d.cantidad || 0) > 0) {
                        for (let i = 0; i < d.cantidad; i++) {
                            units.push({ sequence: seq++, brand: '', observations: d.observaciones || '', code: '' });
                        }
                    }
                    return {
                        type: 'Ensayos Alcance',
                        name: d.ensayo_nombre || '',
                        id: d.ensayo_id,
                        quantity: d.cantidad || 0,
                        quantity2: d.cantidad_entregada || 0,
                        quantity3: 0,
                        quantity4: 0,
                        status: 0,
                        units: units,
                        observaciones: d.observaciones || '',
                        images: []
                    };
                });

                const ahora = new Date().toISOString();
                const borrador = {
                    cotizacion: numero,
                    quoteNumber: numero,
                    cliente: (proc && proc.cliente) || '',
                    status: proc ? String(proc.estado || 'recepcion').toLowerCase() : 'recepcion',
                    fechaRecepcion: (proc && proc.fecha_recepcion) ? String(proc.fecha_recepcion).substring(0, 10) : '',
                    fechaEntrega: (proc && proc.fecha_entrega_cliente) ? String(proc.fecha_entrega_cliente).substring(0, 10) : '',
                    informeNombre: (proc && proc.informe_a_nombre_de) || '',
                    facturarNombre: (proc && proc.facturar_a_nombre_de) || '',
                    facturar: (proc && proc.n_remision) || '',
                    nitEmpresa: (proc && (proc.nit_empresa || proc.empresa)) || '',
                    items: items,
                    timestamp: ahora,
                    _createdAt: ahora,
                    _reconstructedFromDB: true
                };
                if (proc && (proc.firma_cliente_recepcion || proc.firma_cliente_entrega)) {
                    borrador.signatureData = {
                        signatureCanvasRecepcion: proc.firma_cliente_recepcion || null,
                        signatureCanvasEntrega: proc.firma_cliente_entrega || null
                    };
                }
                return borrador;
            };

            // ── update_completitud_proceso: editar/completar datos y firmas del FR-7.4.1 (admin) ──
            // campos: { clienteRecepcionNombre, ..., highTestEntregaCargo } → string ('' limpia)
            // firmas: { firma_cliente_recepcion, firma_cliente_entrega }   → string = set, null = quitar,
            //         clave ausente = no tocar
            if (payload.action === 'update_completitud_proceso') {
                const normNum = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
                const CAMPOS_VALIDOS = [
                    'clienteRecepcionNombre', 'clienteRecepcionCedula', 'clienteRecepcionCargo',
                    'clienteEntregaNombre', 'clienteEntregaCargo', 'clienteEntregaCedula',
                    'highTestRecepcionNombre', 'highTestRecepcionCargo',
                    'highTestEntregaNombre', 'highTestEntregaCargo',
                    // Observaciones generales y lavado (campos del FR-7.4.1 en el borrador)
                    'observaciones',
                    'lavado', 'elementosLavados', 'responsableLavado'
                ];
                const numero = normalizeText(payload.numero_proceso || payload.numero || '');
                if (!numero) return jsonResponse(400, { ok: false, error: 'numero_proceso requerido' });
                const campos = (payload.campos && typeof payload.campos === 'object' && Object.keys(payload.campos).length > 0) ? payload.campos : null;
                const firmas = (payload.firmas && typeof payload.firmas === 'object' && Object.keys(payload.firmas).length > 0) ? payload.firmas : null;
                // Edición por elemento: [{ name, quantity3 (No Usado), quantity4 (Usado), status (Lavados) }]
                // Solo los campos presentes en cada objeto se actualizan; el resto del item queda intacto
                let itemsEditados = null;
                if (Array.isArray(payload.itemsEditados) && payload.itemsEditados.length > 0) {
                    itemsEditados = payload.itemsEditados
                        .filter(e => e && typeof e === 'object' && String(e.name || e.elemento || '').trim() !== '');
                }
                if (!campos && !firmas && !itemsEditados) return jsonResponse(400, { ok: false, error: 'No hay datos para actualizar' });

                const advertencias = [];

                // 1) Firmas → columnas dedicadas por proceso (procesos_acreditados)
                if (firmas) {
                    const firmaUpdate = {};
                    if (Object.prototype.hasOwnProperty.call(firmas, 'firma_cliente_recepcion')) {
                        firmaUpdate.firma_cliente_recepcion = firmas.firma_cliente_recepcion || null;
                    }
                    if (Object.prototype.hasOwnProperty.call(firmas, 'firma_cliente_entrega')) {
                        firmaUpdate.firma_cliente_entrega = firmas.firma_cliente_entrega || null;
                    }
                    if (Object.keys(firmaUpdate).length > 0) {
                        // Buscar el proceso tolerando variantes de formato del número
                        let procId = null;
                        const { data: exactRows, error: exErr } = await supabase
                            .from('procesos_acreditados')
                            .select('id')
                            .eq('numero_proceso', numero)
                            .limit(1);
                        if (!exErr && Array.isArray(exactRows) && exactRows.length > 0) procId = exactRows[0].id;
                        if (!procId) {
                            const sinEspacios = numero.replace(/\s+/g, '');
                            const m = sinEspacios.match(/^(R\d{2})(\d+)$/);
                            const variants = m ? [m[1] + ' ' + m[2], m[1] + m[2]] : [];
                            for (const v of variants) {
                                if (v === numero) continue;
                                const { data: vr } = await supabase
                                    .from('procesos_acreditados')
                                    .select('id')
                                    .eq('numero_proceso', v)
                                    .limit(1);
                                if (Array.isArray(vr) && vr.length > 0) { procId = vr[0].id; break; }
                            }
                        }
                        if (!procId) {
                            advertencias.push('Proceso ' + numero + ' no encontrado en procesos_acreditados');
                        } else {
                            const { error: updErr } = await supabase
                                .from('procesos_acreditados')
                                .update(firmaUpdate)
                                .eq('id', procId);
                            if (updErr) advertencias.push('procesos_acreditados: ' + updErr.message);
                        }
                    }
                }

                // 2) Datos, firmas y elementos editados → draft del proceso dentro de borradores (fila shared)
                //    Escritura por CLAVE con bloqueo optimista (updated_at): NUNCA se reescribe
                //    el borrador completo, para no perder los elementos (items) por carreras
                //    con los guardados simultáneos de recepción de elementos.
                if (campos || firmas || itemsEditados) {
                    let guardado = false;
                    let intento = 0;
                    let reconstruidoDesdeBD = false;

                    while (!guardado && intento < 4) {
                        intento++;

                        const { data: rows, error: rowErr } = await supabase
                            .from('borradores')
                            .select('id, datos, updated_at')
                            .eq('usuario_email', 'shared')
                            .limit(1);
                        if (rowErr) {
                            return jsonResponse(500, { ok: false, error: 'Error leyendo borradores', detail: rowErr.message });
                        }
                        const row = Array.isArray(rows) ? rows[0] : null;
                        if (!row) {
                            return jsonResponse(404, { ok: false, error: 'No existe la fila de borradores compartida' });
                        }

                        const drafts = Array.isArray(row.datos) ? row.datos.map(d => (d && typeof d === 'object') ? { ...d } : d) : [];
                        let idx = drafts.findIndex(d => d && typeof d === 'object' && normNum(d.cotizacion || d.quoteNumber) === normNum(numero));

                        if (idx === -1) {
                            // Caso sin borrador: crear uno COMPLETO con los elementos desde la BD
                            const nuevo = await construirBorradorInicial(numero);
                            drafts.push(nuevo);
                            idx = drafts.length - 1;
                            reconstruidoDesdeBD = true;
                        } else if (!Array.isArray(drafts[idx].items)) {
                            // Borrador sin elementos (creado por versiones previas / localStorage lleno):
                            // completarlo con los items de la BD sin tocar el resto de sus datos
                            const completo = await construirBorradorInicial(numero);
                            if (Array.isArray(completo.items) && completo.items.length > 0) {
                                drafts[idx] = { ...completo, ...drafts[idx], items: completo.items };
                                reconstruidoDesdeBD = true;
                            }
                        }

                        // Fusionar SOLO las claves editadas (items y demás quedan intactos)
                        if (campos) {
                            CAMPOS_VALIDOS.forEach(c => {
                                if (Object.prototype.hasOwnProperty.call(campos, c)) {
                                    drafts[idx][c] = String(campos[c] === null || campos[c] === undefined ? '' : campos[c]).trim();
                                }
                            });
                        }
                        if (firmas) {
                            if (!drafts[idx].signatureData || typeof drafts[idx].signatureData !== 'object') {
                                drafts[idx].signatureData = {};
                            }
                            const sd = drafts[idx].signatureData;
                            if (Object.prototype.hasOwnProperty.call(firmas, 'firma_cliente_recepcion')) {
                                const val = firmas.firma_cliente_recepcion || null;
                                if (val) sd.signatureCanvasRecepcion = val;
                                else { delete sd.signatureCanvasRecepcion; delete sd.signatureCanvas; }
                            }
                            if (Object.prototype.hasOwnProperty.call(firmas, 'firma_cliente_entrega')) {
                                const val = firmas.firma_cliente_entrega || null;
                                if (val) sd.signatureCanvasEntrega = val;
                                else { delete sd.signatureCanvasEntrega; }
                            }
                        }

                        // Edición por elemento (No Usado / Usado / Lavados):
                        // SOLO se toca el campo enviado de cada item; nada más se modifica
                        if (itemsEditados) {
                            const normName = s => String(s || '').trim().toLowerCase();
                            const draftItems = Array.isArray(drafts[idx].items) ? drafts[idx].items : [];
                            if (!Array.isArray(drafts[idx].items) || drafts[idx].items.length === 0) {
                                advertencias.push('El borrador no tiene elementos; no se pudieron editar No Usado/Usado/Lavados');
                            }
                            itemsEditados.forEach(e => {
                                const target = draftItems.find(it =>
                                    it && typeof it === 'object' &&
                                    normName(it.name || it.elemento) === normName(e.name || e.elemento));
                                if (!target) {
                                    advertencias.push('Elemento no encontrado en el borrador: ' + String(e.name || e.elemento));
                                    return;
                                }
                                ['quantity3', 'quantity4', 'status'].forEach(k => {
                                    if (Object.prototype.hasOwnProperty.call(e, k)) {
                                        const v = parseInt(e[k], 10);
                                        if (Number.isFinite(v) && v >= 0) target[k] = v;
                                    }
                                });
                            });
                        }

                        // Bloqueo optimista: solo escribe si nadie más modificó la fila
                        let upd = supabase
                            .from('borradores')
                            .update({ datos: drafts, updated_at: new Date().toISOString() })
                            .eq('id', row.id);
                        if (row.updated_at) upd = upd.eq('updated_at', row.updated_at);
                        const { data: updRes, error: updErr } = await upd.select('id');

                        if (updErr) {
                            return jsonResponse(500, { ok: false, error: 'Error guardando datos del proceso', detail: updErr.message });
                        }
                        // 0 filas afectadas = otra escritura ganó la carrera → releer y reintentar
                        guardado = Array.isArray(updRes) && updRes.length > 0;
                    }

                    if (!guardado) {
                        advertencias.push('No se pudo guardar por escrituras concurrentes, intente de nuevo');
                    } else if (reconstruidoDesdeBD) {
                        advertencias.push('Se creó/completó el borrador con sus elementos desde la base de datos');
                    }
                }

                return jsonResponse(200, { ok: true, warnings: advertencias.length ? advertencias : undefined });
            }

            // Actualizar marcación de un item del detalle
            if (payload.action === 'update_marcacion') {
                const { detalle_id, marcacion, observacion_tecnica } = payload;
                if (!detalle_id) return jsonResponse(400, { ok: false, error: 'detalle_id requerido' });

                const updateData = {};
                if (marcacion !== undefined) updateData.marcacion = marcacion;
                if (observacion_tecnica !== undefined) updateData.observacion_tecnica = observacion_tecnica;

                if (Object.keys(updateData).length === 0) {
                    return jsonResponse(400, { ok: false, error: 'No hay campos para actualizar' });
                }

                const { data, error } = await supabase
                    .from('detalle_procesos_ac')
                    .update(updateData)
                    .eq('id', detalle_id)
                    .select()
                    .limit(1);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar marcación', detail: error.message });
                }

                return jsonResponse(200, { ok: true, item: Array.isArray(data) ? data[0] : data });
            }

            // Actualizar marcación de múltiples items de una vez
            if (payload.action === 'update_marcacion_batch') {
                const { marcaciones } = payload;
                // console.log('UPDATE_MARCACION_BATCH marcaciones:', marcaciones, 'isArray:', Array.isArray(marcaciones), 'length:', marcaciones?.length);
                if (!Array.isArray(marcaciones) || marcaciones.length === 0) {
                    return jsonResponse(400, { ok: false, error: 'Array marcaciones requerido' });
                }

                const results = [];
                let hasError = false;
                let firstError = null;

                for (const item of marcaciones) {
                    const { detalle_id, marcacion, observacion_tecnica } = item;
                    if (!detalle_id) continue;

                    const updateData = {};
                    if (marcacion !== undefined) updateData.marcacion = marcacion;
                    if (observacion_tecnica !== undefined) updateData.observacion_tecnica = observacion_tecnica;

                    if (Object.keys(updateData).length === 0) continue;

                    const { data, error } = await supabase
                        .from('detalle_procesos_ac')
                        .update(updateData)
                        .eq('id', detalle_id)
                        .select()
                        .limit(1);

                    if (error) {
                        hasError = true;
                        if (!firstError) firstError = error;
                        console.error('Error actualizando marcación detalle_id:', detalle_id, error.message);
                    } else {
                        results.push(Array.isArray(data) ? data[0] : data);
                    }
                }

                if (hasError && results.length === 0) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar marcaciones', detail: firstError?.message || 'Verificar columnas marcacion y observacion_tecnica' });
                }

                return jsonResponse(200, { ok: true, updated: results });
            }

            // =============================================
            // MARCACIONES - Sync inteligente (preserva estado por identidad de elemento)
            // =============================================
            if (payload.action === 'create_marcaciones_batch') {
                const { marcaciones } = payload;
                if (!Array.isArray(marcaciones)) {
                    return jsonResponse(400, { ok: false, error: 'Array marcaciones requerido' });
                }

                const procesoId = payload.proceso_id || (marcaciones.length > 0 ? marcaciones[0].proceso_id : null);
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }

                if (marcaciones.length === 0) {
                    const { error: delErr } = await supabase
                        .from('marcaciones_ac')
                        .delete()
                        .eq('proceso_id', procesoId);
                    if (delErr) {
                        console.error('[create_marcaciones_batch] Error deleting all:', delErr.message);
                        return jsonResponse(500, { ok: false, error: 'Error eliminando marcaciones', detail: delErr.message });
                    }
                    return jsonResponse(200, { ok: true, updated: [], inserted: [], deleted: 'all' });
                }

                // FASE 1: Delete ALL existing rows for this proceso
                const { error: delErr } = await supabase
                    .from('marcaciones_ac')
                    .delete()
                    .eq('proceso_id', procesoId);
                if (delErr) {
                    console.error('[create_marcaciones_batch] Error deleting:', delErr.message);
                    return jsonResponse(500, { ok: false, error: 'Error eliminando marcaciones', detail: delErr.message });
                }

                // FASE 2: Insert ALL rows fresh with correct consecutivo order
                const toInsert = marcaciones.map(item => ({
                    proceso_id: procesoId,
                    detalle_id: item.detalle_id || null,
                    ensayo_id: item.ensayo_id || null,
                    consecutivo: item.consecutivo,
                    elemento: item.elemento || '',
                    descripcion: item.descripcion || '',
                    unidad: item.unidad || '',
                    estado: item.estado || 'Pendiente',
                    observacion: item.observacion || '',
                    nci: item.nci || '',
                    calibre_mm2: item.calibre_mm2 ?? null,
                    longitud_m: item.longitud_m ?? null,
                    rm_maxima: item.rm_maxima ?? null,
                    rm_medida: item.rm_medida ?? null,
                    fecha_modificacion: item.fecha_modificacion || new Date().toISOString()
                }));

                const insertResults = [];
                const BATCH_SIZE = 50;
                for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
                    let batch = toInsert.slice(i, i + BATCH_SIZE);
                    for (let attempt = 0; attempt < 3; attempt++) {
                        const { data, error } = await supabase
                            .from('marcaciones_ac')
                            .insert(batch)
                            .select();
                        if (!error) {
                            insertResults.push(...(Array.isArray(data) ? data : [data]));
                            break;
                        }
                        console.error('[create_marcaciones_batch] Error insert (attempt ' + (attempt + 1) + '):', error.message);
                        const msg = String(error.message || '').toLowerCase();
                        const missingCols = [];
                        const m1 = msg.match(/could not find the '([^']+)' column/);
                        if (m1) missingCols.push(m1[1]);
                        const m2 = msg.match(/column\s+"?([^"\s]+)"?\s+does not exist/);
                        if (m2) missingCols.push(m2[1]);
                        if (missingCols.length === 0) break;
                        batch = batch.map(item => {
                            const clean = { ...item };
                            missingCols.forEach(col => { delete clean[col]; });
                            return clean;
                        });
                    }
                }

                return jsonResponse(200, { ok: true, updated: [], inserted: insertResults, deleted: toInsert.length });
            }

            // =============================================
            // MARCACIONES - Consultar por proceso
            // =============================================
            // =============================================
            // MARCACIONES - Actualizar una marcación en marcaciones_ac
            // =============================================
            if (payload.action === 'update_marcacion_ac') {
                const { marcacion_id, nci, observacion, estado } = payload;
                if (!marcacion_id) return jsonResponse(400, { ok: false, error: 'marcacion_id requerido' });

                const updateData = { fecha_modificacion: new Date().toISOString() };
                if (nci !== undefined) updateData.nci = nci;
                if (observacion !== undefined) updateData.observacion = observacion;
                if (estado !== undefined) updateData.estado = estado;

                const { data, error } = await supabase
                    .from('marcaciones_ac')
                    .update(updateData)
                    .eq('id', marcacion_id)
                    .select()
                    .limit(1);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar marcación', detail: error.message });
                }
                return jsonResponse(200, { ok: true, item: Array.isArray(data) ? data[0] : data });
            }

            if (payload.action === 'get_marcaciones_by_proceso') {
                const procesoId = payload.proceso_id;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }

                const { data, error } = await supabase
                    .from('marcaciones_ac')
                    .select('*')
                    .eq('proceso_id', procesoId)
                    .order('consecutivo', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar marcaciones', detail: error.message });
                }

                return jsonResponse(200, { ok: true, marcaciones: data || [] });
            }

            // =============================================
            // MARCACIONES - Resumen por todos los procesos
            // =============================================
            if (payload.action === 'get_marcaciones_resumen') {
                const { data: rpcData, error: rpcError } = await supabase
                    .rpc('get_marcaciones_resumen_rpc');

                if (rpcError) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar resumen de marcaciones', detail: rpcError.message });
                }

                const resumen = {};
                (rpcData || []).forEach(row => {
                    const pid = String(row.proceso_id || '').trim();
                    if (!pid) return;
                    resumen[pid] = {
                        total: Number(row.total) || 0,
                        marcados: Number(row.marcados) || 0,
                        pendientes: Number(row.pendientes) || 0,
                        otros: Number(row.otros) || 0
                    };
                });

                try {
                    const [procesos, detalles] = await Promise.all([
                        fetchAll(supabase, 'procesos_acreditados', 'id, numero_proceso'),
                        fetchAll(supabase, 'detalle_procesos_ac', 'id, proceso_id')
                    ]);

                    const idToNum = {};
                    procesos.forEach(p => {
                        const pid = String(p.id || '').trim();
                        const num = (p.numero_proceso || '').trim();
                        if (pid && num) idToNum[pid] = num;
                    });

                    const detalleToNum = {};
                    detalles.forEach(d => {
                        const did = String(d.id || '').trim();
                        const parentPid = String(d.proceso_id || '').trim();
                        if (did && idToNum[parentPid]) detalleToNum[did] = idToNum[parentPid];
                    });

                    const numToId = {};
                    procesos.forEach(p => {
                        const num = (p.numero_proceso || '').trim();
                        const pid = String(p.id || '').trim();
                        if (num && pid) numToId[num] = pid;
                    });

                    const resumenPids = Object.keys(resumen);
                    resumenPids.forEach(pid => {
                        let num = idToNum[pid];
                        if (!num) num = detalleToNum[pid];
                        if (!num) return;
                        if (!resumen[num]) resumen[num] = resumen[pid];
                        const realId = numToId[num];
                        if (realId && !resumen[realId]) resumen[realId] = resumen[pid];
                    });

                    procesos.forEach(p => {
                        const num = (p.numero_proceso || '').trim();
                        const pid = String(p.id || '').trim();
                        if (num && resumen[num] && pid && !resumen[pid]) {
                            resumen[pid] = resumen[num];
                        }
                    });
                } catch (e) {
                    console.error('[get_marcaciones_resumen] Error enriching:', e.message);
                }

                return jsonResponse(200, { ok: true, resumen });
            }

            // =============================================
            // COTIZACIONES - CRUD completo
            // =============================================

            // Listar cotizaciones con filtros opcionales
            if (payload.action === 'get_cotizaciones') {
                let query = supabase
                    .from('cotizaciones_ac')
                    .select('*');

                if (payload.estado) {
                    query = query.eq('estado', payload.estado);
                }
                if (payload.cliente) {
                    query = query.ilike('cliente', `%${payload.cliente}%`);
                }
                if (payload.cotizacion) {
                    query = query.ilike('cotizacion', `%${payload.cotizacion}%`);
                }

                query = query.order('created_at', { ascending: false });

                if (payload.limit) {
                    query = query.limit(payload.limit);
                }
                if (payload.offset) {
                    query = query.range(payload.offset, payload.offset + (payload.limit || 50) - 1);
                }

                const { data, error } = await query;

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar cotizaciones', detail: error.message });
                }

                return jsonResponse(200, { ok: true, cotizaciones: data || [] });
            }

            // Obtener una cotización por ID
            if (payload.action === 'get_cotizacion') {
                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const { data, error } = await supabase
                    .from('cotizaciones_ac')
                    .select('*')
                    .eq('id', payload.id)
                    .single();

                if (error) {
                    return jsonResponse(404, { ok: false, error: 'Cotización no encontrada', detail: error.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: data });
            }

            // Crear cotización
            if (payload.action === 'add_cotizacion') {
                const procesoId = payload.proceso_id;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }

                const cotizacionData = {
                    proceso_id: procesoId,
                    cotizacion: normalizeText(payload.cotizacion),
                    cliente: normalizeText(payload.cliente),
                    informe_nombre: normalizeText(payload.informe_nombre),
                    items: payload.items || [],
                    total_items: payload.total_items || 0,
                    total_valor: payload.total_valor || 0,
                    estado: payload.estado || 'borrador'
                };

                const { data, error } = await supabase
                    .from('cotizaciones_ac')
                    .insert(cotizacionData)
                    .select()
                    .single();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al crear cotización', detail: error.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: data });
            }

            // Actualizar cotización
            if (payload.action === 'update_cotizacion') {
                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const updates = {};
                if (payload.estado !== undefined) updates.estado = payload.estado;
                if (payload.items !== undefined) updates.items = payload.items;
                if (payload.total_items !== undefined) updates.total_items = payload.total_items;
                if (payload.total_valor !== undefined) updates.total_valor = payload.total_valor;
                if (payload.cliente !== undefined) updates.cliente = normalizeText(payload.cliente);
                if (payload.informe_nombre !== undefined) updates.informe_nombre = normalizeText(payload.informe_nombre);

                const { data, error } = await supabase
                    .from('cotizaciones_ac')
                    .update(updates)
                    .eq('id', payload.id)
                    .select()
                    .single();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar cotización', detail: error.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: data });
            }

            // Cambiar estado de cotización
            if (payload.action === 'update_cotizacion_estado') {
                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }
                if (!payload.estado) {
                    return jsonResponse(400, { ok: false, error: 'estado requerido' });
                }

                const { data, error } = await supabase
                    .from('cotizaciones_ac')
                    .update({ estado: payload.estado })
                    .eq('id', payload.id)
                    .select()
                    .single();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al cambiar estado', detail: error.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: data });
            }

            // Eliminar cotización
            if (payload.action === 'delete_cotizacion') {
                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const { error } = await supabase
                    .from('cotizaciones_ac')
                    .delete()
                    .eq('id', payload.id);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al eliminar cotización', detail: error.message });
                }

                return jsonResponse(200, { ok: true });
            }

            // Generar cotización desde una recepción existente
            if (payload.action === 'generar_cotizacion') {
                const procesoId = payload.proceso_id;
                if (!procesoId) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });
                }

                // 1. Obtener el proceso
                const { data: proceso, error: errProceso } = await supabase
                    .from('procesos_acreditados')
                    .select('*')
                    .eq('id', procesoId)
                    .single();

                if (errProceso || !proceso) {
                    return jsonResponse(404, { ok: false, error: 'Recepción no encontrada' });
                }

                // 2. Obtener el detalle (items)
                const { data: detalle } = await supabase
                    .from('detalle_procesos_ac')
                    .select('*, ensayos_acreditados(nombre, categoria)')
                    .eq('proceso_id', procesoId);

                // 3. Construir items para la cotización
                const items = [];
                if (Array.isArray(detalle)) {
                    for (const d of detalle) {
                        items.push({
                            ensayo_id: d.ensayo_id,
                            nombre: d.ensayos_acreditados?.nombre || '',
                            categoria: d.ensayos_acreditados?.categoria || '',
                            cantidad: d.cantidad || 0,
                            marca: d.marca || '',
                            precio_unitario: 0,
                            subtotal: 0
                        });
                    }
                }

                // 4. Crear la cotización
                const cotizacionData = {
                    proceso_id: procesoId,
                    cotizacion: normalizeText(proceso.numero_proceso),
                    cliente: normalizeText(proceso.cliente),
                    informe_nombre: normalizeText(proceso.n_informe),
                    items: items,
                    total_items: items.length,
                    total_valor: 0,
                    estado: 'borrador'
                };

                const { data: nuevaCotizacion, error: errInsert } = await supabase
                    .from('cotizaciones_ac')
                    .insert(cotizacionData)
                    .select()
                    .single();

                if (errInsert) {
                    return jsonResponse(500, { ok: false, error: 'Error al crear cotización', detail: errInsert.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: nuevaCotizacion });
            }

            // Duplicar cotización
            if (payload.action === 'duplicate_cotizacion') {
                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const { data: original, error: errFind } = await supabase
                    .from('cotizaciones_ac')
                    .select('*')
                    .eq('id', payload.id)
                    .single();

                if (errFind || !original) {
                    return jsonResponse(404, { ok: false, error: 'Cotización original no encontrada' });
                }

                const copia = {
                    proceso_id: original.proceso_id,
                    cotizacion: normalizeText(original.cotizacion),
                    cliente: original.cliente,
                    informe_nombre: original.informe_nombre,
                    items: original.items,
                    total_items: original.total_items,
                    total_valor: original.total_valor,
                    estado: 'borrador'
                };

                const { data: nueva, error: errDup } = await supabase
                    .from('cotizaciones_ac')
                    .insert(copia)
                    .select()
                    .single();

                if (errDup) {
                    return jsonResponse(500, { ok: false, error: 'Error al duplicar cotización', detail: errDup.message });
                }

                return jsonResponse(200, { ok: true, cotizacion: nueva });
            }

            // ── GESTIÓN DE TARIFAS (tarifas_ensayos) ──

            // Listar tarifas con filtros opcionales (búsqueda, tipo, cliente, vigencia)
            // Incluye la lista de clientes para el selector del formulario
            if (payload.action === 'get_tarifas') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                let query = supabase
                    .from('tarifas_ensayos')
                    .select('*');

                if (payload.tipo_tarifa) {
                    query = query.eq('tipo_tarifa', payload.tipo_tarifa);
                }
                if (payload.cliente_id) {
                    query = query.eq('cliente_id', payload.cliente_id);
                }
                if (payload.vigente === true) {
                    query = query.eq('vigente', true);
                }
                if (payload.q) {
                    const q = String(payload.q).replace(/[%_\\]/g, (m) => '\\' + m);
                    query = query.or(`ensayo.ilike.%${q}%,producto.ilike.%${q}%`);
                }

                const { data, error } = await query.order('ensayo', { ascending: true });

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al consultar tarifas', detail: error.message });
                }

                // Resolver nombre del cliente asociado a cada tarifa por cliente
                const clienteIds = [...new Set((data || []).map((t) => t.cliente_id).filter(Boolean))];
                const mapClientes = {};
                if (clienteIds.length) {
                    const { data: rowsClientes, error: errCli } = await supabase
                        .from('clientes')
                        .select('id, nombre_empresa')
                        .in('id', clienteIds);
                    if (!errCli && Array.isArray(rowsClientes)) {
                        rowsClientes.forEach((c) => { mapClientes[c.id] = c.nombre_empresa; });
                    }
                }

                const tarifas = (data || []).map((t) => Object.assign({}, t, {
                    cliente_nombre: t.cliente_id ? (mapClientes[t.cliente_id] || null) : null
                }));

                const { data: todosClientes, error: errTodos } = await supabase
                    .from('clientes')
                    .select('id, nombre_empresa')
                    .order('nombre_empresa', { ascending: true });

                return jsonResponse(200, {
                    ok: true,
                    tarifas,
                    clientes: errTodos ? [] : (todosClientes || [])
                });
            }

            // Crear tarifa
            if (payload.action === 'add_tarifa') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                const ensayo = normalizeText(payload.ensayo);
                const producto = normalizeText(payload.producto);
                if (!ensayo || !producto) {
                    return jsonResponse(400, { ok: false, error: 'ensayo y producto son obligatorios' });
                }

                const tipoTarifa = normalizeText(payload.tipo_tarifa) || 'base';
                const tipoPrecio = normalizeText(payload.tipo_precio) || 'fijo';
                const precioFijo = payload.precio_fijo != null ? Number(payload.precio_fijo) : null;
                if (tipoPrecio === 'fijo' && (!Number.isFinite(precioFijo) || precioFijo < 0)) {
                    return jsonResponse(400, { ok: false, error: 'precio_fijo válido es obligatorio' });
                }
                if (tipoTarifa === 'cliente' && !payload.cliente_id) {
                    return jsonResponse(400, { ok: false, error: 'cliente_id es obligatorio para tarifas por cliente' });
                }

                const fila = {
                    tipo_tarifa: tipoTarifa,
                    cliente_id: tipoTarifa === 'cliente' ? payload.cliente_id : null,
                    ensayo,
                    producto,
                    documento_normativo: normalizeText(payload.documento_normativo) || null,
                    tipo_precio: tipoPrecio,
                    precio_fijo: Number.isFinite(precioFijo) ? precioFijo : null,
                    descuento_porcentaje: payload.descuento_porcentaje != null ? Number(payload.descuento_porcentaje) : null,
                    precio_base_referencia: payload.precio_base_referencia != null ? Number(payload.precio_base_referencia) : null,
                    precio_final_congelado: payload.precio_final_congelado != null ? Number(payload.precio_final_congelado) : null,
                    vigente: payload.vigente !== false,
                    fecha_inicio: payload.fecha_inicio || new Date().toISOString().slice(0, 10),
                    fecha_fin: payload.fecha_fin || null,
                    creado_por: vAdmin.admin && vAdmin.admin.id ? vAdmin.admin.id : null
                };

                const { data, error } = await supabase
                    .from('tarifas_ensayos')
                    .insert(fila)
                    .select()
                    .single();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al crear tarifa', detail: error.message });
                }

                return jsonResponse(200, { ok: true, tarifa: data });
            }

            // Actualizar tarifa (parcial: solo los campos enviados)
            if (payload.action === 'update_tarifa') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const updates = {};
                if (payload.tipo_tarifa !== undefined) updates.tipo_tarifa = normalizeText(payload.tipo_tarifa) || 'base';
                if (payload.cliente_id !== undefined) updates.cliente_id = payload.cliente_id || null;
                if (payload.ensayo !== undefined) updates.ensayo = normalizeText(payload.ensayo);
                if (payload.producto !== undefined) updates.producto = normalizeText(payload.producto);
                if (payload.documento_normativo !== undefined) updates.documento_normativo = normalizeText(payload.documento_normativo) || null;
                if (payload.tipo_precio !== undefined) updates.tipo_precio = normalizeText(payload.tipo_precio) || 'fijo';
                if (payload.precio_fijo !== undefined) updates.precio_fijo = payload.precio_fijo === null ? null : Number(payload.precio_fijo);
                if (payload.descuento_porcentaje !== undefined) updates.descuento_porcentaje = payload.descuento_porcentaje === null ? null : Number(payload.descuento_porcentaje);
                if (payload.precio_base_referencia !== undefined) updates.precio_base_referencia = payload.precio_base_referencia === null ? null : Number(payload.precio_base_referencia);
                if (payload.precio_final_congelado !== undefined) updates.precio_final_congelado = payload.precio_final_congelado === null ? null : Number(payload.precio_final_congelado);
                if (payload.vigente !== undefined) updates.vigente = !!payload.vigente;
                if (payload.fecha_inicio !== undefined && payload.fecha_inicio) updates.fecha_inicio = payload.fecha_inicio;
                if (payload.fecha_fin !== undefined) updates.fecha_fin = payload.fecha_fin || null;

                if (Object.keys(updates).length === 0) {
                    return jsonResponse(400, { ok: false, error: 'No hay campos para actualizar' });
                }

                const { data, error } = await supabase
                    .from('tarifas_ensayos')
                    .update(updates)
                    .eq('id', payload.id)
                    .select()
                    .single();

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al actualizar tarifa', detail: error.message });
                }

                return jsonResponse(200, { ok: true, tarifa: data });
            }

            // Eliminar tarifa
            if (payload.action === 'delete_tarifa') {
                const vAdmin = await validarSesionAdmin(supabase, payload);
                if (vAdmin.error) return vAdmin.error;

                if (!payload.id) {
                    return jsonResponse(400, { ok: false, error: 'id requerido' });
                }

                const { error } = await supabase
                    .from('tarifas_ensayos')
                    .delete()
                    .eq('id', payload.id);

                if (error) {
                    return jsonResponse(500, { ok: false, error: 'Error al eliminar tarifa', detail: error.message });
                }

                return jsonResponse(200, { ok: true });
            }

            // ── GESTIÓN DE INFORMES (informes_ensayo_ac + Storage) ──

            // Obtener informes de un proceso
            if (payload.action === 'get_informes_proceso') {
                const procesoId = normalizeText(payload.proceso_id);
                if (!procesoId) return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });

                const { data, error } = await supabase
                    .from('informes_ensayo_ac')
                    .select('*')
                    .eq('proceso_id', procesoId)
                    .order('version', { ascending: false });

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true, informes: data || [] });
            }

            // Buscar informe público por número (para verificación pública)
            // Busca directamente en procesos_acreditados por n_informe
            if (payload.action === 'search_informe_publico') {
                const nInforme = normalizeText(payload.n_informe);
                if (!nInforme) return jsonResponse(400, { ok: false, error: 'n_informe requerido' });

                // 1. Buscar en procesos_acreditados por n_informe (exacto)
                let { data: proceso } = await supabase
                    .from('procesos_acreditados')
                    .select('*')
                    .ilike('n_informe', nInforme)
                    .maybeSingle();

                // 2. Si no encontró, buscar sin espacios ni guiones
                if (!proceso) {
                    const stripped = nInforme.replace(/[\s\-]/g, '');
                    // fetchAll: paginado, sin corte de 1000 filas (sino los procesos
                    // más recientes no se podían encontrar por n_informe)
                    try {
                        const todos = await fetchAll(supabase, 'procesos_acreditados', '*');
                        proceso = todos.find(p => {
                            const pNorm = (p.n_informe || '').toUpperCase().replace(/[\s\-]/g, '');
                            return pNorm === stripped;
                        }) || null;
                    } catch (e) {
                        proceso = null;
                    }
                }

                if (!proceso) return jsonResponse(200, { ok: false, found: false, message: 'Informe no encontrado' });

                // Buscar informe activo asociado al proceso (si existe)
                const { data: informeActivo } = await supabase
                    .from('informes_ensayo_ac')
                    .select('*')
                    .eq('proceso_id', proceso.id)
                    .eq('activo', true)
                    .order('version', { ascending: false })
                    .limit(1)
                    .maybeSingle();

                return jsonResponse(200, {
                    ok: true,
                    found: true,
                    informe: {
                        n_informe: proceso.n_informe,
                        fecha_recepcion: informeActivo?.fecha_recepcion || proceso.fecha_recepcion || '—',
                        fecha_entrega_cliente: informeActivo?.fecha_entrega_cliente || proceso.fecha_entrega_cliente || '—',
                        version: informeActivo?.version || 1,
                        activo: informeActivo?.activo ?? true,
                        nombre_documento: informeActivo?.nombre_documento || proceso.n_informe || '—',
                        cliente: proceso.cliente || proceso.empresa || '—',
                        informe_a_nombre_de: proceso.informe_a_nombre_de || proceso.cliente || proceso.empresa || '—',
                        numero_proceso: proceso.numero_proceso || '—',
                        producto: proceso.producto || '—',
                        tipo_prueba: proceso.tipo_prueba || '—',
                        norma_referencia: proceso.norma_referencia || '—',
                        estado: proceso.estado || '—',
                    }
                });
            }

            // Obtener informe activo de un proceso
            if (payload.action === 'get_informe_activo') {
                const procesoId = normalizeText(payload.proceso_id);
                if (!procesoId) return jsonResponse(400, { ok: false, error: 'proceso_id requerido' });

                const { data, error } = await supabase
                    .from('informes_ensayo_ac')
                    .select('*')
                    .eq('proceso_id', procesoId)
                    .eq('activo', true)
                    .limit(1)
                    .single();

                if (error && error.code !== 'PGRST116') return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true, informe: data || null });
            }

            // Subir informe PDF (con versionado automático)
            if (payload.action === 'upload_informe') {
                const procesoId = normalizeText(payload.proceso_id);
                const nombreDocumento = normalizeText(payload.nombre_documento);
                const archivoPdf = normalizeText(payload.archivo_pdf);
                if (!procesoId || !archivoPdf) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id y archivo_pdf requeridos' });
                }

                // Obtener última versión del proceso
                const { data: existing } = await supabase
                    .from('informes_ensayo_ac')
                    .select('version')
                    .eq('proceso_id', procesoId)
                    .order('version', { ascending: false })
                    .limit(1);

                const nextVersion = (existing && existing.length > 0) ? (existing[0].version || 0) + 1 : 1;

                // Desactivar versiones anteriores con el mismo nombre en el mismo proceso
                if (nombreDocumento) {
                    await supabase
                        .from('informes_ensayo_ac')
                        .update({ activo: false })
                        .eq('proceso_id', procesoId)
                        .eq('nombre_documento', nombreDocumento)
                        .eq('activo', true);
                }

                // Insertar nueva versión
                const insertData = {
                    proceso_id: procesoId,
                    nombre_documento: nombreDocumento || `Informe ${procesoId}`,
                    archivo_pdf: archivoPdf,
                    version: nextVersion,
                    activo: true
                };

                const { data: nuevoInforme, error: errInsert } = await supabase
                    .from('informes_ensayo_ac')
                    .insert(insertData)
                    .select()
                    .single();

                if (errInsert) return jsonResponse(500, { ok: false, error: errInsert.message });
                return jsonResponse(200, { ok: true, informe: nuevoInforme });
            }

            // Subir archivo PDF a Storage + crear registro en informes_ensayo_ac
            if (payload.action === 'upload_informe_file') {
                const procesoId = normalizeText(payload.proceso_id);
                const nombreDocumento = normalizeText(payload.nombre_documento);
                const fileBase64 = payload.file_base64;
                const fileMime = payload.file_mime || 'application/pdf';
                const fileExt = payload.file_ext || 'pdf';
                if (!procesoId || !fileBase64) {
                    return jsonResponse(400, { ok: false, error: 'proceso_id y file_base64 requeridos' });
                }

                // Decodificar base64
                const buffer = Buffer.from(fileBase64, 'base64');
                const filePath = `${procesoId}/${Date.now()}_informe.${fileExt}`;

                // Subir a Supabase Storage
                const { error: uploadError } = await supabase
                    .storage
                    .from('Informes')
                    .upload(filePath, buffer, { contentType: fileMime, upsert: false });

                if (uploadError) {
                    return jsonResponse(500, { ok: false, error: 'Error subiendo archivo: ' + uploadError.message });
                }

                // Obtener URL pública
                const { data: urlData } = supabase
                    .storage
                    .from('Informes')
                    .getPublicUrl(filePath);

                const publicUrl = urlData?.publicUrl || '';

                // Obtener última versión
                const { data: existing } = await supabase
                    .from('informes_ensayo_ac')
                    .select('version')
                    .eq('proceso_id', procesoId)
                    .order('version', { ascending: false })
                    .limit(1);

                const nextVersion = (existing && existing.length > 0) ? (existing[0].version || 0) + 1 : 1;

                // Desactivar versiones anteriores con el mismo nombre en el mismo proceso
                if (nombreDocumento) {
                    await supabase
                        .from('informes_ensayo_ac')
                        .update({ activo: false })
                        .eq('proceso_id', procesoId)
                        .eq('nombre_documento', nombreDocumento)
                        .eq('activo', true);
                }

                // Insertar registro
                const insertData = {
                    proceso_id: procesoId,
                    nombre_documento: nombreDocumento || `Informe ${procesoId}`,
                    archivo_pdf: publicUrl || filePath,
                    version: nextVersion,
                    activo: true,
                    visible_cliente: payload.visible_cliente || '1'
                };

                const { data: nuevoInforme, error: errInsert } = await supabase
                    .from('informes_ensayo_ac')
                    .insert(insertData)
                    .select()
                    .single();

                if (errInsert) return jsonResponse(500, { ok: false, error: errInsert.message });
                return jsonResponse(200, { ok: true, informe: nuevoInforme });
            }

            // Eliminar informe
            if (payload.action === 'delete_informe') {
                const id = payload.id;
                if (!id) return jsonResponse(400, { ok: false, error: 'id requerido' });

                const { error } = await supabase
                    .from('informes_ensayo_ac')
                    .delete()
                    .eq('id', id);

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true });
            }

            // Actualizar visibilidad de informe para cliente
            if (payload.action === 'update_informe_visibilidad') {
                const informeId = payload.informe_id;
                const visibleCliente = payload.visible_cliente;
                if (!informeId) return jsonResponse(400, { ok: false, error: 'informe_id requerido' });

                const { error } = await supabase
                    .from('informes_ensayo_ac')
                    .update({ visible_cliente: visibleCliente })
                    .eq('id', informeId);

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true });
            }

            // Obtener URL firmada para descargar PDF desde Storage
            if (payload.action === 'get_informe_download_url') {
                const filePath = normalizeText(payload.file_path);
                if (!filePath) return jsonResponse(400, { ok: false, error: 'file_path requerido' });

                const fileName = payload.file_name
                    ? normalizeText(payload.file_name)
                    : true;

                const { data, error } = await supabase
                    .storage
                    .from('Informes')
                    .createSignedUrl(filePath, 3600, {
                        download: fileName
                    });

                let signedUrl = data?.signedUrl || '';
                if (signedUrl) {
                    try { signedUrl = decodeURI(signedUrl); } catch (e) {}
                }

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true, signedUrl });
            }

            // Obtener URL pública para previsualizar PDF
            if (payload.action === 'get_informe_public_url') {
                const filePath = normalizeText(payload.file_path);
                if (!filePath) return jsonResponse(400, { ok: false, error: 'file_path requerido' });

                const { data } = supabase
                    .storage
                    .from('Informes')
                    .getPublicUrl(filePath);

                return jsonResponse(200, { ok: true, publicUrl: data?.publicUrl || '' });
            }

            // Listar archivos en Storage (carpeta de un proceso)
            if (payload.action === 'list_informe_files') {
                const folderPath = normalizeText(payload.folder_path) || '';
                const { data, error } = await supabase
                    .storage
                    .from('Informes')
                    .list(folderPath, { limit: 50, sortBy: { column: 'created_at', order: 'desc' } });

                if (error) return jsonResponse(500, { ok: false, error: error.message });
                return jsonResponse(200, { ok: true, files: data || [] });
            }

            // ── STATS DE INFORMES ──
            if (payload.action === 'get_informes_stats') {
                // Traer todos los procesos acreditados (fetchAll: paginado, sin corte de 1000)
                const todosProcesos = await fetchAll(supabase, 'procesos_acreditados', 'id');

                const procesos = todosProcesos || [];

                // Traer informes para saber qué procesos tienen registro en la tabla de informes
                const informesRows = await fetchAll(supabase, 'informes_ensayo_ac', 'id, version, activo, created_at, proceso_id');

                const rows = informesRows || [];

                // Procesos que tienen al menos un registro en informes_ensayo_ac
                const procesosConInforme = new Set(rows.map(r => r.proceso_id).filter(Boolean));

                // TOTAL = todos los procesos acreditados
                const total = procesos.length;

                // VIGENTES = procesos que tienen al menos un informe subido
                const vigentes = procesos.filter(p => procesosConInforme.has(p.id)).length;

                // SIN INFORME = los que no tienen ningún registro en informes_ensayo_ac
                const sinInforme = total - vigentes;

                // Último informe cargado
                let ultimoCargado = null;
                rows.forEach(r => {
                    if (r.created_at && (!ultimoCargado || r.created_at > ultimoCargado)) {
                        ultimoCargado = r.created_at;
                    }
                });

                // Versionados
                const versionados = rows.filter(r => (r.version || 1) > 1).length;

                return jsonResponse(200, {
                    ok: true,
                    stats: {
                        total,
                        vigentes,
                        versionados,
                        ultimo_cargado: ultimoCargado,
                        procesos_sin_informe: sinInforme,
                        total_procesos: total
                    }
                });
            }

            // ── PROCESOS SIN INFORME ──
            if (payload.action === 'get_procesos_sin_informe') {
                try {
                    // Traer todos los procesos acreditados (fetchAll: paginado, sin corte de 1000)
                    const todosProcesos = await fetchAll(supabase, 'procesos_acreditados', '*');

                    const procesos = todosProcesos || [];

                    // Traer procesos que tienen al menos un informe (paginado: informes_ensayo_ac
                    // superará 1000 filas y un informe existente no visto se duplicaría)
                    const informesRows = await fetchAll(supabase, 'informes_ensayo_ac', 'proceso_id');

                    const procesosConInforme = new Set((informesRows || []).map(r => r.proceso_id).filter(Boolean));

                    // Filtrar solo los que NO tienen informe
                    const sinInforme = procesos.filter(p => !procesosConInforme.has(p.id));

                    return jsonResponse(200, { ok: true, procesos: sinInforme });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── INFORMES POR CLIENTE (para portal cliente) ──
            if (payload.action === 'get_informes_cliente') {
                try {
                    const cliente = normalizeText(payload.cliente);
                    if (!cliente) return jsonResponse(400, { ok: false, error: 'cliente requerido' });

                // 1. Traer procesos del cliente (solo los que tengan n_informe lleno, no guiones ni vacíos)
                const { data: todosProcesos, error: errProc } = await supabase
                    .from('procesos_acreditados')
                    .select('*')
                    .ilike('cliente', `%${cliente}%`);

                if (errProc) return jsonResponse(500, { ok: false, error: 'Error procesos: ' + errProc.message });

                // Filtrar solo los que tengan n_informe real (no null, vacío ni guión)
                const procesosRows = (todosProcesos || []).filter(p => {
                    const ni = (p.n_informe || '').trim();
                    return ni && ni !== '-' && ni !== '—';
                });
                    if (procesosRows.length === 0) return jsonResponse(200, { ok: true, informes: [] });

                    const procesoIds = procesosRows.map(p => p.id);

                    // 2. Traer informes activos de esos procesos (solo la version actual)
                    const { data: informes, error: errInf } = await supabase
                        .from('informes_ensayo_ac')
                        .select('*')
                        .in('proceso_id', procesoIds)
                        .eq('activo', true)
                        .order('created_at', { ascending: false });

                    if (errInf) return jsonResponse(500, { ok: false, error: 'Error informes: ' + errInf.message });

                    // 3. Cruzar datos
                    const procMap = {};
                    procesosRows.forEach(p => { procMap[p.id] = p; });

                    const result = (informes || []).map(inf => {
                        const proc = procMap[inf.proceso_id] || {};
                        return {
                            id: inf.id,
                            proceso_id: inf.proceso_id,
                            numero_proceso: proc.numero_proceso || '',
                            cliente: proc.cliente || cliente,
                            informe_a_nombre_de: proc.informe_a_nombre_de || proc.cliente || cliente,
                            n_informe: proc.n_informe || '',
                            nombre_documento: inf.nombre_documento || '',
                            archivo_pdf: inf.archivo_pdf || '',
                            version: inf.version || 1,
                            activo: inf.activo || false,
                            created_at: inf.created_at || '',
                            fecha_entrega: proc.fecha_entrega_cliente || '',
                            estado: proc.estado || '',
                            tipo: proc.tipo || 'Ensayo',
                            visible_cliente: inf.visible_cliente !== undefined ? inf.visible_cliente : '1'
                        };
                    });

                    return jsonResponse(200, { ok: true, informes: result });
                } catch (innerErr) {
                    return jsonResponse(500, { ok: false, error: 'Error interno get_informes_cliente: ' + innerErr.message });
                }
            }

            // ── IMPORTAR INFORMES EXISTENTES DESDE STORAGE ──
            if (payload.action === 'import_informes_from_storage') {
                const SUPABASE_URL = process.env.SUPABASE_URL;
                const supabaseStorageUrl = `${SUPABASE_URL}/storage/v1/object/public/Informes`;

                // 1. Listar todos los archivos del bucket (raíz)
                const { data: files, error: listError } = await supabase
                    .storage
                    .from('Informes')
                    .list('', { limit: 200, sortBy: { column: 'name', order: 'asc' } });

                if (listError) return jsonResponse(500, { ok: false, error: 'Error listando archivos: ' + listError.message });

                const pdfFiles = (files || []).filter(f => f.name && f.name.toLowerCase().endsWith('.pdf'));

                // 2. Obtener todos los procesos para buscar por numero_proceso
                //    (fetchAll: paginado, sin corte de 1000 filas)
                const procesos = await fetchAll(supabase, 'procesos_acreditados', 'id, numero_proceso');

                const procesoMap = {};
                (procesos || []).forEach(p => {
                    if (p.numero_proceso) procesoMap[p.numero_proceso.trim()] = p.id;
                });

                // 3. Obtener informes existentes para evitar duplicados
                //    (paginado: si no se ven todos, se re-importarían informes ya existentes)
                const existentes = await fetchAll(supabase, 'informes_ensayo_ac', 'proceso_id, nombre_documento');

                const existentesSet = new Set();
                (existentes || []).forEach(e => {
                    existentesSet.add(`${e.proceso_id}|||${(e.nombre_documento || '').trim()}`);
                });

                // 4. Procesar cada archivo
                let importados = 0;
                let duplicados = 0;
                let errores = 0;
                let sinProceso = 0;
                const resultados = [];

                for (const file of pdfFiles) {
                    const fileName = file.name;
                    const fileNameNoExt = fileName.replace(/\.pdf$/i, '');

                    // Extraer número de proceso: "HT-R26 0001 ..." → "R26 0001"
                    const match = fileName.match(/R26\s*\d{4}/i);
                    if (!match) {
                        sinProceso++;
                        resultados.push({ archivo: fileName, estado: 'sin_proceso', detalle: 'No se detectó R26 XXXX en el nombre' });
                        continue;
                    }

                    const numProceso = match[0].toUpperCase().replace(/\s+/g, ' ').trim();
                    const procesoId = procesoMap[numProceso];

                    if (!procesoId) {
                        sinProceso++;
                        resultados.push({ archivo: fileName, estado: 'proceso_no_encontrado', detalle: `No se encontró proceso ${numProceso} en DB` });
                        continue;
                    }

                    // Verificar duplicado
                    const key = `${procesoId}|||${fileNameNoExt.trim()}`;
                    if (existentesSet.has(key)) {
                        duplicados++;
                        resultados.push({ archivo: fileName, estado: 'duplicado', detalle: `Proceso ${numProceso} ya tiene este documento` });
                        continue;
                    }

                    // Construir URL pública
                    const fileUrl = `${supabaseStorageUrl}/${encodeURIComponent(fileName)}`;

                    // Desactivar informe activo anterior del mismo proceso y documento
                    await supabase
                        .from('informes_ensayo_ac')
                        .update({ activo: false })
                        .eq('proceso_id', procesoId)
                        .eq('nombre_documento', fileNameNoExt.trim())
                        .eq('activo', true);

                    // Insertar registro
                    const { error: insertError } = await supabase
                        .from('informes_ensayo_ac')
                        .insert({
                            proceso_id: procesoId,
                            nombre_documento: fileNameNoExt.trim(),
                            archivo_pdf: fileUrl,
                            version: 1,
                            activo: true
                        });

                    if (insertError) {
                        errores++;
                        resultados.push({ archivo: fileName, estado: 'error', detalle: insertError.message });
                    } else {
                        importados++;
                        existentesSet.add(key);
                        resultados.push({ archivo: fileName, estado: 'importado', proceso_id: procesoId, numero_proceso: numProceso });
                    }
                }

                return jsonResponse(200, {
                    ok: true,
                    resumen: {
                        total_archivos: pdfFiles.length,
                        importados,
                        duplicados,
                        errores,
                        sin_proceso: sinProceso
                    },
                    resultados
                });
            }

            // ── CARGA MASIVA DE INFORMES ──
            if (payload.action === 'upload_informes_bulk') {
                const files = payload.files || [];
                const omitDuplicates = payload.omit_duplicates !== false;
                const createVersion = payload.create_version !== false;
                const replaceActive = payload.replace_active === true;
                const SUPABASE_URL = process.env.SUPABASE_URL;
                const supabaseStorageUrl = `${SUPABASE_URL}/storage/v1/object/public/Informes`;

                if (!files.length) return jsonResponse(400, { ok: false, error: 'No se enviaron archivos' });

                // Obtener todos los procesos (fetchAll: paginado, sin corte de 1000 filas)
                const procesos = await fetchAll(supabase, 'procesos_acreditados', 'id, numero_proceso');

                const procesoMap = {};
                (procesos || []).forEach(p => {
                    if (p.numero_proceso) procesoMap[p.numero_proceso.trim()] = p.id;
                });

                // Obtener informes existentes (paginado: si no se ven todos,
                // esta carga masiva duplicaría informes ya registrados)
                const existentes = await fetchAll(supabase, 'informes_ensayo_ac', 'proceso_id, nombre_documento, version, activo');

                const existentesMap = {};
                (existentes || []).forEach(e => {
                    const key = `${e.proceso_id}|||${(e.nombre_documento || '').trim()}`;
                    if (!existentesMap[key]) existentesMap[key] = [];
                    existentesMap[key].push(e);
                });

                let importados = 0;
                let versionados = 0;
                let duplicados = 0;
                let errores = 0;
                const resultados = [];

                for (let i = 0; i < files.length; i++) {
                    const file = files[i];
                    const fileName = file.name || `archivo_${i}.pdf`;
                    const fileBase64 = file.base64;
                    const fileNameNoExt = fileName.replace(/\.pdf$/i, '');

                    // Detectar R26
                    const match = fileName.match(/R26\s*\d{4}/i);
                    if (!match) {
                        errores++;
                        resultados.push({ archivo: fileName, estado: 'error', detalle: 'No se detectó R26 XXXX' });
                        continue;
                    }

                    const numProceso = match[0].toUpperCase().replace(/\s+/g, ' ').trim();
                    const procesoId = procesoMap[numProceso];

                    if (!procesoId) {
                        errores++;
                        resultados.push({ archivo: fileName, estado: 'error', detalle: `Proceso ${numProceso} no encontrado` });
                        continue;
                    }

                    // Verificar si ya existe informe activo para este proceso
                    const key = `${procesoId}|||${fileNameNoExt.trim()}`;
                    const existentesParaProceso = existentesMap[key] || [];
                    const existeActivo = existentesParaProceso.some(e => e.activo === true);

                    if (existeActivo && omitDuplicates && !createVersion && !replaceActive) {
                        duplicados++;
                        resultados.push({ archivo: fileName, estado: 'duplicado', detalle: `Ya existe informe activo para ${numProceso}` });
                        continue;
                    }

                    // Subir archivo a Storage
                    const filePath = `${procesoId}/${Date.now()}_${i}_bulk.pdf`;
                    let publicUrl = '';

                    try {
                        const buffer = Buffer.from(fileBase64, 'base64');
                        const { error: uploadError } = await supabase
                            .storage
                            .from('Informes')
                            .upload(filePath, buffer, { contentType: 'application/pdf', upsert: false });

                        if (uploadError) throw new Error(uploadError.message);

                        const { data: urlData } = supabase.storage.from('Informes').getPublicUrl(filePath);
                        publicUrl = urlData?.publicUrl || '';
                    } catch (uploadErr) {
                        errores++;
                        resultados.push({ archivo: fileName, estado: 'error', detalle: 'Error Storage: ' + uploadErr.message });
                        continue;
                    }

                    // Determinar versión
                    let nextVersion = 1;
                    let shouldDeactivate = false;

                    if (existeActivo && (createVersion || replaceActive)) {
                        const maxVersion = Math.max(...existentesParaProceso.map(e => e.version || 1));
                        nextVersion = maxVersion + 1;
                        shouldDeactivate = true;
                    } else if (existeActivo) {
                        nextVersion = (existentesParaProceso[0]?.version || 0) + 1;
                        shouldDeactivate = true;
                    }

                    // Desactivar versiones anteriores con el mismo nombre en el mismo proceso
                    if (shouldDeactivate && fileNameNoExt) {
                        await supabase
                            .from('informes_ensayo_ac')
                            .update({ activo: false })
                            .eq('proceso_id', procesoId)
                            .eq('nombre_documento', fileNameNoExt.trim())
                            .eq('activo', true);
                    }

                    // Insertar registro
                    const { error: insertError } = await supabase
                        .from('informes_ensayo_ac')
                        .insert({
                            proceso_id: procesoId,
                            nombre_documento: fileNameNoExt.trim(),
                            archivo_pdf: publicUrl || `${supabaseStorageUrl}/${encodeURIComponent(filePath)}`,
                            version: nextVersion,
                            activo: true
                        });

                    if (insertError) {
                        errores++;
                        resultados.push({ archivo: fileName, estado: 'error', detalle: insertError.message });
                    } else {
                        if (existeActivo) {
                            versionados++;
                            resultados.push({ archivo: fileName, estado: 'versionado', proceso_id: procesoId, numero_proceso: numProceso, version: nextVersion });
                        } else {
                            importados++;
                            resultados.push({ archivo: fileName, estado: 'importado', proceso_id: procesoId, numero_proceso: numProceso, version: nextVersion });
                        }
                        // Agregar al mapa para futuros duplicados
                        const newKey = `${procesoId}|||${fileNameNoExt.trim()}`;
                        if (!existentesMap[newKey]) existentesMap[newKey] = [];
                        existentesMap[newKey].push({ proceso_id: procesoId, nombre_documento: fileNameNoExt.trim(), version: nextVersion, activo: true });
                    }
                }

                return jsonResponse(200, {
                    ok: true,
                    resumen: {
                        total: files.length,
                        importados,
                        versionados,
                        duplicados,
                        errores
                    },
                    resultados
                });
            }

            // ── BACKFILL: Llenar informe_a_nombre_de con cliente donde esté vacío ──
            if (payload.action === 'backfill_informe_a_nombre_de') {
                // fetchAll: paginado, sin corte de 1000 filas (sino los procesos más
                // recientes quedarían sin backfillear)
                let procesos;
                try {
                    procesos = await fetchAll(supabase, 'procesos_acreditados', 'id, cliente, informe_a_nombre_de');
                } catch (e) {
                    return jsonResponse(500, { ok: false, error: e.message });
                }

                const vacios = (procesos || []).filter(p => {
                    const v = (p.informe_a_nombre_de || '').trim();
                    return !v || v === '-' || v === '—';
                });

                let actualizados = 0;
                let errores = 0;
                for (const p of vacios) {
                    const cliente = (p.cliente || '').trim();
                    if (!cliente) { errores++; continue; }
                    const { error: updErr } = await supabase
                        .from('procesos_acreditados')
                        .update({ informe_a_nombre_de: cliente })
                        .eq('id', p.id);
                    if (updErr) { errores++; } else { actualizados++; }
                }

                return jsonResponse(200, {
                    ok: true,
                    total_registros: (procesos || []).length,
                    vacios_encontrados: vacios.length,
                    actualizados,
                    errores
                });
            }

            // =============================================
            // DASHBOARD - Estadísticas generales
            // =============================================
            if (payload.action === 'get_dashboard_stats') {
                // Requiere sesión administrativa: protege el dashboard y
                // registra actividad del usuario (via validarSesionAdmin).
                const vDashAdmin = await validarSesionAdmin(supabase, payload);
                if (vDashAdmin.error) return vDashAdmin.error;

                try {
                    const dashFechaDesde = payload.fecha_desde || '';
                    const dashFechaHasta = payload.fecha_hasta || '';
                    const dashCliente = payload.cliente || '';
                    const dashEstado = payload.estado || '';
                    const dashMes = payload.mes || '';

                    // fetchAll pagina en bloques de 1000: .range(0,9999) solo devuelve
                    // 1000 filas (límite PostgREST) y truncaba silenciosamente los datos
                    const [clientesArr, procesosArr, cotizacionesArr, informesArr, ensayosArr, detalleElementosArr, marcacionesArr] = await Promise.all([
                        fetchAll(supabase, 'clientes', 'id, created_at'),
                        fetchAll(supabase, 'procesos_acreditados', 'id,numero_proceso,cliente,estado,fecha_recepcion,fecha_entrega_cliente,fecha_finalizado,created_at,caso_activo,n_informe,informe_a_nombre_de,facturar_a_nombre_de,fecha_ejecucion,n_remision,responsable_marcacion,lpdp_cliente_recepcion,lpdp_cliente_entrega'),
                        fetchAll(supabase, 'cotizaciones_ac', 'id, cliente, estado, total_valor, created_at, cotizacion'),
                        fetchAll(supabase, 'informes_ensayo_ac', 'id, proceso_id, created_at, activo'),
                        fetchAll(supabase, 'ensayos_acreditados', 'id, nombre, categoria'),
                        fetchAll(supabase, 'detalle_procesos_ac', 'proceso_id, cantidad'),
                        fetchAll(supabase, 'marcaciones_ac', 'id, proceso_id, estado')
                    ]);

                    const clientes = clientesArr || [];
                    let procesos = procesosArr || [];
                    const cotizaciones = cotizacionesArr || [];
                    const informes = informesArr || [];
                    const ensayos = ensayosArr || [];
                    const detalleElementosAll = detalleElementosArr || [];
                    const marcaciones = marcacionesArr || [];

                    // ── Aplicar filtros del dashboard ──
                    if (dashFechaDesde) {
                        procesos = procesos.filter(p => {
                            const f = (p.fecha_recepcion || '').substring(0, 10);
                            return f >= dashFechaDesde;
                        });
                    }
                    if (dashFechaHasta) {
                        procesos = procesos.filter(p => {
                            const f = (p.fecha_recepcion || '').substring(0, 10);
                            return f <= dashFechaHasta;
                        });
                    }
                    if (dashMes) {
                        procesos = procesos.filter(p => {
                            const f = (p.fecha_recepcion || '').substring(0, 7);
                            return f === dashMes;
                        });
                    }
                    if (dashCliente) {
                        procesos = procesos.filter(p => (p.cliente || '').trim().toLowerCase() === dashCliente.toLowerCase());
                    }
                    if (dashEstado) {
                        procesos = procesos.filter(p => normalizeStatusKey(p.estado || '') === normalizeStatusKey(dashEstado));
                    }

                    // Set de IDs de procesos filtrados (para filtrar Top 10, Categorías, etc.)
                    const filteredProcesoIds = new Set(procesos.map(p => p.id));
                    const hasActiveFilters = dashFechaDesde || dashFechaHasta || dashMes || dashCliente || dashEstado;

                    // Último cliente creado
                    let ultimoCliente = null;
                    let penultimoCliente = null;
                    try {
                        const { data: latestClients } = await supabase
                            .from('clientes')
                            .select('*')
                            .order('created_at', { ascending: false })
                            .limit(2);
                        if (latestClients && latestClients.length > 0) {
                            const c = latestClients[0];
                            const nombre = pickFirstValue(c, ['nombre', 'nombre_completo', 'contacto', 'representante', 'nombre_empresa', 'empresa', 'razon_social']) || c.email || 'Sin nombre';
                            ultimoCliente = {
                                nombre,
                                fecha: c.created_at || null
                            };
                        }
                        if (latestClients && latestClients.length > 1) {
                            const p = latestClients[1];
                            const nombreP = pickFirstValue(p, ['nombre', 'nombre_completo', 'contacto', 'representante', 'nombre_empresa', 'empresa', 'razon_social']) || p.email || 'Sin nombre';
                            penultimoCliente = {
                                nombre: nombreP,
                                fecha: p.created_at || null
                            };
                        }
                        // Calcular frecuencia promedio entre clientes
                        if (clientes.length >= 2) {
                            const fechas = clientes
                                .map(c => c.created_at ? new Date(c.created_at).getTime() : 0)
                                .filter(t => t > 0)
                                .sort((a, b) => b - a);
                            if (fechas.length >= 2) {
                                let totalDias = 0;
                                for (let i = 0; i < fechas.length - 1; i++) {
                                    totalDias += (fechas[i] - fechas[i + 1]) / (1000 * 60 * 60 * 24);
                                }
                                const promedioDias = totalDias / (fechas.length - 1);
                                ultimoCliente = ultimoCliente || {};
                                ultimoCliente.frecuenciaDias = Math.round(promedioDias * 10) / 10;
                                ultimoCliente.totalClientes = clientes.length;
                            }
                        }
                    } catch (_) {}

                    // ── Clientes por Mes ──
                    const clientesPorMes = {};
                    clientes.forEach(c => {
                        const fechaStr = (c.created_at || '').substring(0, 10);
                        if (fechaStr && /^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) {
                            const key = fechaStr.substring(0, 7);
                            clientesPorMes[key] = (clientesPorMes[key] || 0) + 1;
                        }
                    });

                    // ── KPIs principales ──
                    const totalProcesos = procesos.length;
                    const totalClientes = clientes.length;
                    const totalCotizaciones = cotizaciones.length;
                    const totalInformes = informes.length;
                    const totalEnsayos = ensayos.length;

                    // Informes Generados (procesos con n_informe válido)
                    const informesGenerados = procesos.filter(p => {
                        const n = (p.n_informe || '').trim();
                        return n && n !== '-' && n !== '—';
                    }).length;

                    // Clientes Atendidos (COUNT DISTINCT cliente)
                    const clientesSet = new Set();
                    procesos.forEach(p => {
                        const c = (p.cliente || '').trim();
                        if (c && c !== '-' && c !== '—') clientesSet.add(c);
                    });
                    const clientesAtendidos = clientesSet.size;

                    // Procesos Finalizados
                    const procesosFinalizados = procesos.filter(p => (p.estado || '').trim().toLowerCase() === 'finalizado').length;
                    const procesosActivos = totalProcesos - procesosFinalizados;

                    // ── Recepciones por Mes ──
                    const recepcionesPorMes = {};
                    procesos.forEach(p => {
                        const fechaStr = (p.fecha_recepcion || '').substring(0, 10);
                        if (fechaStr && /^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) {
                            const key = fechaStr.substring(0, 7);
                            recepcionesPorMes[key] = (recepcionesPorMes[key] || 0) + 1;
                        }
                    });

                    // ── Procesos por Estado ──
                    const procesosPorEstado = {};
                    procesos.forEach(p => {
                        const estado = (p.estado || 'Sin estado').trim();
                        procesosPorEstado[estado] = (procesosPorEstado[estado] || 0) + 1;
                    });

                    // ── Cotizaciones por estado ──
                    const cotizacionesPorEstado = {};
                    cotizaciones.forEach(c => {
                        const estado = (c.estado || 'borrador').trim();
                        cotizacionesPorEstado[estado] = (cotizacionesPorEstado[estado] || 0) + 1;
                    });
                    const valorTotalCotizado = cotizaciones.reduce((sum, c) => sum + (parseFloat(c.total_valor) || 0), 0);

                    // ── Top 10 elementos más recibidos (desde detalle_procesos_ac) ──
                    let detalleElementos;
                    if (hasActiveFilters) {
                        detalleElementos = await fetchAllDetalle(supabase, 'cantidad, proceso_id, ensayos_acreditados(nombre)', [...filteredProcesoIds]);
                    } else {
                        detalleElementos = await fetchAllDetalle(supabase, 'cantidad, proceso_id, ensayos_acreditados(nombre)');
                    }
                    const elementosPorCantidad = {};
                    const elementoRecepciones = {};
                    detalleElementos.forEach(d => {
                        const nombre = (d.ensayos_acreditados?.nombre || '').trim();
                        if (!nombre || nombre === '-') return;
                        const cant = parseInt(d.cantidad) || 0;
                        elementosPorCantidad[nombre] = (elementosPorCantidad[nombre] || 0) + cant;
                        if (!elementoRecepciones[nombre]) elementoRecepciones[nombre] = new Set();
                        elementoRecepciones[nombre].add(d.proceso_id);
                    });
                    const topEnsayos = Object.entries(elementosPorCantidad)
                        .map(([nombre, count]) => ({ nombre, count, recepciones: elementoRecepciones[nombre]?.size || 0 }))
                        .sort((a, b) => b.count - a.count)
                        .slice(0, 10);

                    // Unidades Recibidas (from filtered detalleElementos)
                    const unidadesRecibidas = detalleElementos.reduce((sum, d) => sum + (parseInt(d.cantidad) || 0), 0);

                    // ── Unidades por Mes (total de todos los elementos) ──
                    const procesoFechaMap = {};
                    procesos.forEach(p => {
                        const fechaStr = (p.fecha_recepcion || '').substring(0, 10);
                        if (fechaStr && /^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) {
                            procesoFechaMap[p.id] = fechaStr.substring(0, 7);
                        }
                    });
                    const unidadesPorMes = {};
                    const recepcionesElementosPorMes = {};
                    detalleElementos.forEach(d => {
                        const mes = procesoFechaMap[d.proceso_id];
                        if (!mes) return;
                        const cant = parseInt(d.cantidad) || 0;
                        unidadesPorMes[mes] = (unidadesPorMes[mes] || 0) + cant;
                        if (!recepcionesElementosPorMes[mes]) recepcionesElementosPorMes[mes] = new Set();
                        recepcionesElementosPorMes[mes].add(d.proceso_id);
                    });
                    const recepcionesElementosPorMesCount = {};
                    Object.entries(recepcionesElementosPorMes).forEach(([mes, set]) => {
                        recepcionesElementosPorMesCount[mes] = set.size;
                    });

                    // ── Elementos por Categoría ──
                    let detalleConEnsayo;
                    if (hasActiveFilters) {
                        detalleConEnsayo = await fetchAllDetalle(supabase, 'cantidad, ensayos_acreditados(categoria)', [...filteredProcesoIds]);
                    } else {
                        detalleConEnsayo = await fetchAllDetalle(supabase, 'cantidad, ensayos_acreditados(categoria)');
                    }
                    const categoriaUnidades = {};
                    (detalleConEnsayo || []).forEach(d => {
                        const cat = d.ensayos_acreditados?.categoria || 'Otros';
                        const cant = parseInt(d.cantidad) || 0;
                        categoriaUnidades[cat] = (categoriaUnidades[cat] || 0) + cant;
                    });
                    const totalUnidadesCat = Object.values(categoriaUnidades).reduce((a, b) => a + b, 0) || 1;
                    const elementosPorCategoria = Object.entries(categoriaUnidades)
                        .map(([nombre, unidades]) => ({ nombre, unidades, porcentaje: Math.round((unidades / totalUnidadesCat) * 100) }))
                        .sort((a, b) => b.unidades - a.unidades);

                    // ── Top 5 Clientes por Unidades Recibidas ──
                    let detalleConProceso;
                    if (hasActiveFilters) {
                        detalleConProceso = await fetchAllDetalle(supabase, 'cantidad, proceso_id, procesos_acreditados(cliente)', [...filteredProcesoIds]);
                    } else {
                        detalleConProceso = await fetchAllDetalle(supabase, 'cantidad, proceso_id, procesos_acreditados(cliente)');
                    }
                    const clienteUnidades = {};
                    (detalleConProceso || []).forEach(d => {
                        const cliente = (d.procesos_acreditados?.cliente || '').trim();
                        if (!cliente || cliente === '-' || cliente === '—') return;
                        clienteUnidades[cliente] = (clienteUnidades[cliente] || 0) + (parseInt(d.cantidad) || 0);
                    });
                    const totalUnidadesClientes = Object.values(clienteUnidades).reduce((a, b) => a + b, 0) || 1;
                    const allClientesUnidades = Object.entries(clienteUnidades)
                        .map(([nombre, unidades]) => ({ nombre, unidades, porcentaje: Math.round((unidades / totalUnidadesClientes) * 100) }))
                        .sort((a, b) => b.unidades - a.unidades);
                    const topClientesUnidades = allClientesUnidades.slice(0, 6);

                    // ── Top clientes por procesos (para la gráfica de barras) ──
                    const clienteProcesoCount = {};
                    procesos.forEach(p => {
                        const cliente = (p.cliente || '').trim();
                        if (!cliente || cliente === '-' || cliente === '—') return;
                        clienteProcesoCount[cliente] = (clienteProcesoCount[cliente] || 0) + 1;
                    });
                    const topClientes = Object.entries(clienteProcesoCount)
                        .map(([nombre, count]) => ({ nombre, count }))
                        .sort((a, b) => b.count - a.count)
                        .slice(0, 10);

                    // ── Top 5 Clientes por Procesos (con porcentaje) ──
                    const totalProcesosConCliente = Object.values(clienteProcesoCount).reduce((a, b) => a + b, 0) || 1;
                    const allClientesProcesos = Object.entries(clienteProcesoCount)
                        .map(([nombre, count]) => ({ nombre, count, porcentaje: Math.round((count / totalProcesosConCliente) * 100) }))
                        .sort((a, b) => b.count - a.count);
                    const top5ClientesProcesos = allClientesProcesos.slice(0, 6);

                    // ── Actividad reciente (últimos 6 procesos) ──
                    const actividadReciente = [...procesos]
                        .sort((a, b) => {
                            const tsA = new Date(a.fecha_recepcion || a.created_at || 0).getTime();
                            const tsB = new Date(b.fecha_recepcion || b.created_at || 0).getTime();
                            if (tsB !== tsA) return tsB - tsA;
                            const tsCreateA = new Date(a.created_at || 0).getTime();
                            const tsCreateB = new Date(b.created_at || 0).getTime();
                            if (tsCreateB !== tsCreateA) return tsCreateB - tsCreateA;
                            return (b.id || 0) - (a.id || 0);
                        })
                        .slice(0, 6)
                        .map(p => {
                            const numero = p.numero_proceso || p.n_remision || p.numero || p.id || '';
                            const nInf = (p.n_informe || '').trim();
                            const informeReal = (nInf && nInf !== '-' && nInf !== '—') ? nInf : '';
                            return {
                                numero_proceso: numero,
                                cliente: p.cliente || '',
                                informe: informeReal,
                                informe_a_nombre_de: p.informe_a_nombre_de || '',
                                estado: p.estado || '',
                                fecha: p.fecha_recepcion || ''
                            };
                        });

                    // ── Últimas recepciones (para la tabla) ──
                    const ultimasRecepciones = [...procesos]
                        .sort((a, b) => {
                            const tsA = new Date(a.fecha_recepcion || a.created_at || 0).getTime();
                            const tsB = new Date(b.fecha_recepcion || b.created_at || 0).getTime();
                            if (tsB !== tsA) return tsB - tsA;
                            const tsCreateA = new Date(a.created_at || 0).getTime();
                            const tsCreateB = new Date(b.created_at || 0).getTime();
                            if (tsCreateB !== tsCreateA) return tsCreateB - tsCreateA;
                            return (b.id || 0) - (a.id || 0);
                        })
                        .slice(0, 7)
                        .map(p => {
                            const num = (p.numero_proceso || p.n_remision || p.numero || '').trim();
                            const nInf = (p.n_informe || '').trim();
                            let estado = (p.estado || '').trim();
                            // Mapear estados a etiquetas legibles
                            const estadoMap = {
                                'recepcion': 'Recepción',
                                'lavado': 'Lavado',
                                'en-proceso-de-ensayo': 'Ensayo',
                                'entrega-cliente': 'Entrega',
                                'informe-de-ensayo': 'Informe',
                                'finalizado': 'Finalizado'
                            };
                            estado = estadoMap[estado.toLowerCase()] || estado;
                            // Contar elementos de este proceso
                            const elemCount = detalleElementosAll.filter(d => d.proceso_id === p.id).reduce((sum, d) => sum + (parseInt(d.cantidad) || 0), 0);
                            return {
                                numero_proceso: num,
                                cliente: p.cliente || '',
                                fecha: p.fecha_recepcion || '',
                                estado,
                                elementos: elemCount
                            };
                        });

                    // ── Indicadores del Laboratorio ──
                    const elementoMasRecibido = topEnsayos.length > 0 ? { nombre: topEnsayos[0].nombre, unidades: topEnsayos[0].count } : null;
                    const clienteMasUnidades = topClientesUnidades.length > 0 ? { nombre: topClientesUnidades[0].nombre, unidades: topClientesUnidades[0].unidades } : null;
                    const recepcionMasReciente = ultimasRecepciones.length > 0 ? ultimasRecepciones[0].numero_proceso : null;
                    const promedioUnidadesPorRecepcion = totalProcesos > 0 ? Math.round((unidadesRecibidas / totalProcesos) * 10) / 10 : 0;

                    // Cliente con más recepciones (procesos)
                    const clienteMasRecepciones = topClientes.length > 0 ? { nombre: topClientes[0].nombre, recepciones: topClientes[0].count } : null;

                    // Tiempo promedio de entrega (recepción → entrega al cliente)
                    let tiempoPromedioEntrega = 0;
                    const procesosConEntrega = procesos.filter(p => p.fecha_recepcion && p.fecha_entrega_cliente);
                    if (procesosConEntrega.length > 0) {
                        const totalDiasEntrega = procesosConEntrega.reduce((sum, p) => {
                            const inicio = new Date(p.fecha_recepcion);
                            const fin = new Date(p.fecha_entrega_cliente);
                            const dias = Math.ceil((fin - inicio) / (1000 * 60 * 60 * 24));
                            return sum + (dias > 0 ? dias : 0);
                        }, 0);
                        tiempoPromedioEntrega = Math.round((totalDiasEntrega / procesosConEntrega.length) * 10) / 10;
                    }

                    // ── Flujo de procesos ──
                    const flujoProcesos = {
                        recibidos: procesos.filter(p => normalizeStatusKey(p.estado) === 'recepcion').length || totalProcesos,
                        informe: procesos.filter(p => { const e = normalizeStatusKey(p.estado); return e === 'informe-de-ensayo'; }).length,
                        ensayo: procesos.filter(p => { const e = normalizeStatusKey(p.estado); return e === 'en-proceso-de-ensayo'; }).length,
                        entrega: procesos.filter(p => { const e = normalizeStatusKey(p.estado); return e === 'entrega-cliente'; }).length,
                        finalizado: procesosFinalizados
                    };

                    // ── Marcaciones resumen ──
                    const marcacionesResumen = { total: marcaciones.length, marcados: 0, pendientes: 0 };
                    marcaciones.forEach(m => {
                        const est = (m.estado || '').toLowerCase();
                        if (est === 'marcado') marcacionesResumen.marcados++;
                        else if (est === 'pendiente') marcacionesResumen.pendientes++;
                    });

                    const informesActivos = informes.filter(i => i.activo).length;
                    const informesVigentes = new Set(informes.map(i => i.proceso_id)).size;

                    // ── Promedio de Días de Entrega por Cliente ──
                    const promedioDiasEntregaCliente = { clientes: [], promedioGeneral: 0 };
                    const clienteDias = {};

                    procesos.forEach(p => {
                        const cliente = (p.cliente || '').trim();
                        if (!cliente) return;
                        if (!p.fecha_recepcion || !p.fecha_entrega_cliente) return;

                        const inicio = new Date(p.fecha_recepcion);
                        const fin = new Date(p.fecha_entrega_cliente);
                        const dias = Math.ceil((fin - inicio) / (1000 * 60 * 60 * 24));
                        if (dias < 0) return;

                        if (!clienteDias[cliente]) clienteDias[cliente] = [];
                        clienteDias[cliente].push(dias);
                    });

                    let totalDiasGeneral = 0;
                    let totalProcesosGeneral = 0;

                    Object.keys(clienteDias).sort().forEach(cliente => {
                        const diasArr = clienteDias[cliente];
                        const suma = diasArr.reduce((a, b) => a + b, 0);
                        const promedio = Math.round((suma / diasArr.length) * 10) / 10;
                        promedioDiasEntregaCliente.clientes.push({
                            nombre: cliente,
                            promedio,
                            cantidad: diasArr.length,
                            minimo: Math.min(...diasArr),
                            maximo: Math.max(...diasArr)
                        });
                        totalDiasGeneral += suma;
                        totalProcesosGeneral += diasArr.length;
                    });

                    // Ordenar por promedio (mayor a menor)
                    promedioDiasEntregaCliente.clientes.sort((a, b) => b.promedio - a.promedio);

                    promedioDiasEntregaCliente.promedioGeneral = totalProcesosGeneral > 0
                        ? Math.round((totalDiasGeneral / totalProcesosGeneral) * 10) / 10
                        : 0;

                    // ── Promedio de Elementos por Cliente ──
                    const promedioElementosPorCliente = { clientes: [], promedioGeneral: 0 };
                    let totalElementosGeneral = 0;
                    let totalProcesosElemGeneral = 0;

                    Object.keys(clienteUnidades).sort().forEach(cliente => {
                        const unidades = clienteUnidades[cliente] || 0;
                        const procesos = clienteProcesoCount[cliente] || 0;
                        if (procesos === 0) return;
                        const promedio = Math.round((unidades / procesos) * 10) / 10;
                        promedioElementosPorCliente.clientes.push({
                            nombre: cliente,
                            promedio,
                            totalUnidades: unidades,
                            totalProcesos: procesos
                        });
                        totalElementosGeneral += unidades;
                        totalProcesosElemGeneral += procesos;
                    });

                    // Ordenar por promedio (mayor a menor)
                    promedioElementosPorCliente.clientes.sort((a, b) => b.promedio - a.promedio);

                    promedioElementosPorCliente.promedioGeneral = totalProcesosElemGeneral > 0
                        ? Math.round((totalElementosGeneral / totalProcesosElemGeneral) * 10) / 10
                        : 0;

                    // ── Listas para filtros del dashboard (usando TODOS los procesos, sin filtro) ──
                    const allClientesForFilter = [...new Set((procesosArr || []).map(p => (p.cliente || '').trim()).filter(c => c && c !== '-' && c !== '—'))].sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
                    const allEstadosForFilter = [...new Set((procesosArr || []).map(p => (p.estado || '').trim()))].filter(Boolean).sort();
                    const allMesesMap = {};
                    (procesosArr || []).forEach(p => {
                        const f = (p.fecha_recepcion || '').substring(0, 7);
                        if (f && /^\d{4}-\d{2}$/.test(f) && !allMesesMap[f]) {
                            allMesesMap[f] = true;
                        }
                    });
                    const allMesesForFilter = Object.keys(allMesesMap).sort().reverse().map(m => {
                        const [y, mo] = m.split('-');
                        const monthNames = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];
                        return { value: m, label: `${monthNames[parseInt(mo)-1]} ${y}` };
                    });

                    return jsonResponse(200, {
                        ok: true,
                        stats: {
                            totalClientes,
                            totalProcesos,
                            totalCotizaciones,
                            totalInformes,
                            totalEnsayos,
                            ingresosMes: procesos.reduce((sum, p) => sum + (parseFloat(p.valor) || 0), 0),
                            unidadesRecibidas,
                            informesGenerados,
                            clientesAtendidos,
                            procesosFinalizados,
                            procesosActivos,
                            recepcionesPorMes,
                            valorTotalCotizado,
                            procesosPorEstado,
                            cotizacionesPorEstado,
                            topClientes,
                            topClientesUnidades,
                            allClientesUnidades,
                            top5ClientesProcesos,
                            allClientesProcesos,
                            topEnsayos,
                            allElementos: Object.entries(elementosPorCantidad)
                                .map(([nombre, count]) => ({ nombre, count, recepciones: elementoRecepciones[nombre]?.size || 0 }))
                                .sort((a, b) => b.count - a.count),
                            unidadesPorMes,
                            recepcionesElementosPorMes: recepcionesElementosPorMesCount,
                            elementosPorCategoria,
                            actividadReciente,
                            ultimasRecepciones,
                            elementoMasRecibido,
                            clienteMasUnidades,
                            clienteMasRecepciones,
                            recepcionMasReciente,
                            promedioUnidadesPorRecepcion,
                            tiempoPromedioEntrega,
                            flujoProcesos,
                            marcacionesResumen,
                            informesActivos,
                            informesVigentes,
                            ultimoCliente,
                            penultimoCliente,
                            clientesPorMes,
                            allClientesForFilter,
                            allEstadosForFilter,
                            allMesesForFilter,
                            promedioDiasEntregaCliente,
                            promedioElementosPorCliente
                        }
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: 'Error obteniendo stats: ' + err.message });
                }
            }

            // ── REPARACIÓN: Reconstruir detalle_procesos_ac desde borradores ──
            if (payload.action === 'repair_detalle_procesos') {
                const log = [];
                const stats = { procesosReconstruidos: 0, procesosOmitidos: 0, registrosInsertados: 0, elementosSinCoincidencia: [] };

                try {
                    // 1. Obtener todos los procesos (fetchAll: paginado, sin corte de 1000)
                    const procesos = await fetchAll(supabase, 'procesos_acreditados', 'id, numero_proceso, cliente');

                    // 2. Obtener procesos que YA tienen detalle (si no paginaba, los últimos 8
                    //    parecían "sin detalle" y este backfill habría duplicado sus filas)
                    const conDetalle = await fetchAll(supabase, 'detalle_procesos_ac', 'proceso_id');
                    const idsConDetalle = new Set((conDetalle || []).map(d => d.proceso_id));

                    // 3. Filtrar solo procesos sin detalle
                    const sinDetalle = (procesos || []).filter(p => !idsConDetalle.has(p.id));
                    log.push(`Procesos totales: ${(procesos || []).length}`);
                    log.push(`Ya tienen detalle: ${idsConDetalle.size}`);
                    log.push(`Sin detalle (candidatos): ${sinDetalle.length}`);

                    if (sinDetalle.length === 0) {
                        return jsonResponse(200, { ok: true, message: 'No hay procesos sin detalle', stats, log });
                    }

                    // 4. Obtener todos los borradores
                    const { data: borrRows } = await supabase
                        .from('borradores')
                        .select('datos');
                    const allDrafts = [];
                    if (Array.isArray(borrRows)) {
                        borrRows.forEach(row => {
                            if (Array.isArray(row.datos)) {
                                row.datos.forEach(d => {
                                    if (!allDrafts.some(x => JSON.stringify(x) === JSON.stringify(d))) {
                                        allDrafts.push(d);
                                    }
                                });
                            }
                        });
                    }
                    log.push(`Borradores disponibles: ${allDrafts.length}`);

                    // 5. Obtener catálogo de ensayos (nombre → id)
                    const { data: ensayos } = await supabase
                        .from('ensayos_acreditados')
                        .select('id, nombre');
                    const ensayoMap = {};
                    (ensayos || []).forEach(e => {
                        const key = (e.nombre || '').trim().toLowerCase();
                        if (key) ensayoMap[key] = e.id;
                    });
                    log.push(`Ensayos en catálogo: ${(ensayos || []).length}`);

                    // 6. Para cada proceso sin detalle, buscar borrador y reconstruir
                    for (const proceso of sinDetalle) {
                        const numProceso = (proceso.numero_proceso || '').trim();

                        // Buscar borrador por cotizacion/numero_proceso
                        const borrador = allDrafts.find(d => {
                            const cot = String(d.cotizacion || d.quoteNumber || '').trim();
                            return cot === numProceso;
                        });

                        if (!borrador) {
                            log.push(`⚠ ${numProceso}: sin borrador encontrado`);
                            stats.procesosOmitidos++;
                            continue;
                        }

                        const items = Array.isArray(borrador.items) ? borrador.items : [];
                        if (items.length === 0) {
                            log.push(`⚠ ${numProceso}: borrador sin items`);
                            stats.procesosOmitidos++;
                            continue;
                        }

                        const detalleInsert = [];

                        for (const item of items) {
                            const nombre = (item.name || '').trim();
                            const ensayoId = ensayoMap[nombre.toLowerCase()];

                            if (!ensayoId) {
                                log.push(`⚠ ${numProceso}: elemento "${nombre}" sin coincidencia en ensayos_acreditados`);
                                stats.elementosSinCoincidencia.push({ proceso: numProceso, elemento: nombre });
                                continue;
                            }

                            // Si tiene brandSummary, crear un registro por marca
                            const brandSummary = Array.isArray(item.brandSummary) ? item.brandSummary : [];
                            if (brandSummary.length > 0) {
                                for (const bs of brandSummary) {
                                    const cantidad = parseInt(bs.count) || 0;
                                    if (cantidad > 0) {
                                        detalleInsert.push({
                                            proceso_id: proceso.id,
                                            ensayo_id: ensayoId,
                                            cantidad,
                                            marca: bs.brand || '',
                                            observaciones: item.observaciones || '',
                                            marcacion: 'Pendiente'
                                        });
                                    }
                                }
                            } else {
                                // Sin brandSummary: crear un registro con la cantidad total
                                const cantidad = parseInt(item.quantity) || 0;
                                if (cantidad > 0) {
                                    detalleInsert.push({
                                        proceso_id: proceso.id,
                                        ensayo_id: ensayoId,
                                        cantidad,
                                        marca: '',
                                        observaciones: item.observaciones || '',
                                        marcacion: 'Pendiente'
                                    });
                                }
                            }
                        }

                        if (detalleInsert.length === 0) {
                            log.push(`⚠ ${numProceso}: 0 registros válidos para insertar`);
                            stats.procesosOmitidos++;
                            continue;
                        }

                        // Insertar detalle (idempotente: verificar una vez más)
                        const { data: yaExiste } = await supabase
                            .from('detalle_procesos_ac')
                            .select('id')
                            .eq('proceso_id', proceso.id)
                            .limit(1);

                        if (Array.isArray(yaExiste) && yaExiste.length > 0) {
                            log.push(`⏭ ${numProceso}: detalle creado concurrentemente, omitiendo`);
                            stats.procesosOmitidos++;
                            continue;
                        }

                        const { error: errInsert } = await supabase
                            .from('detalle_procesos_ac')
                            .insert(detalleInsert);

                        if (errInsert) {
                            log.push(`✗ ${numProceso}: error insertando (${errInsert.message})`);
                            stats.procesosOmitidos++;
                            continue;
                        }

                        log.push(`✓ ${numProceso}: ${detalleInsert.length} registros insertados`);
                        stats.procesosReconstruidos++;
                        stats.registrosInsertados += detalleInsert.length;
                    }

                    return jsonResponse(200, { ok: true, stats, log });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: 'Error en reparación: ' + err.message, stats, log });
                }
            }

            // ── Configuración de la empresa (desde clientes) ──
            if (payload.action === 'get_empresa_config') {
                try {
                    const { data, error } = await supabase
                        .from('clientes')
                        .select('*')
                        .ilike('nombre_empresa', '%high test%')
                        .limit(1)
                        .single();

                    if (error || !data) {
                        // Si no encuentra, devolver valores vacíos
                        return jsonResponse(200, { ok: true, config: {
                            nombre: 'HIGH TEST SAS',
                            nit: '',
                            direccion: '',
                            ciudad: 'Bogotá D.C.',
                            telefono: '',
                            email: '',
                            web: 'www.hightestsas.com',
                            representante_legal: '',
                            soporte_email: ''
                        }});
                    }

                    const config = {
                        nombre: data.nombre_empresa || '',
                        nit: data.nit || data.nit_empresa || '',
                        direccion: data.direccion || '',
                        ciudad: 'Bogotá D.C.',
                        telefono: data.telefono || '',
                        email: data.email || '',
                        web: 'www.hightestsas.com',
                        representante_legal: data.representante_legal || data.contacto_principal || '',
                        soporte_email: data.soporte_email || data.email || ''
                    };

                    return jsonResponse(200, { ok: true, config });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            if (payload.action === 'update_empresa_config') {
                try {
                    const { config } = payload;
                    if (!config) {
                        return jsonResponse(400, { ok: false, error: 'Datos de configuración requeridos' });
                    }

                    // Buscar el cliente High Test
                    const { data: existing } = await supabase
                        .from('clientes')
                        .select('id')
                        .ilike('nombre_empresa', '%high test%')
                        .limit(1)
                        .single();

                    if (existing) {
                        // Actualizar
                        const updateData = {
                            nombre_empresa: config.nombre,
                            nit: config.nit,
                            direccion: config.direccion,
                            telefono: config.telefono,
                            email: config.email,
                            contacto_principal: config.representante_legal
                        };
                        const { error } = await supabase
                            .from('clientes')
                            .update(updateData)
                            .eq('id', existing.id);

                        if (error) {
                            return jsonResponse(500, { ok: false, error: error.message });
                        }
                    }

                    return jsonResponse(200, { ok: true, message: 'Configuración guardada exitosamente' });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Configuración del Sistema (parámetros) ──
            if (payload.action === 'get_system_config') {
                try {
                    const { data, error } = await supabase
                        .from('system_config')
                        .select('*')
                        .limit(1)
                        .single();

                    if (error || !data) {
                        // Devolver valores por defecto
                        return jsonResponse(200, { ok: true, config: {
                            auto_guardado: true,
                            frecuencia_auto_guardado: 5,
                            generar_pdf_auto: true,
                            notificacionesCorreo: true
                        }});
                    }

                    return jsonResponse(200, { ok: true, config: data });
                } catch (err) {
                    return jsonResponse(200, { ok: true, config: {
                        auto_guardado: true,
                        frecuencia_auto_guardado: 5,
                        generar_pdf_auto: true,
                        notificacionesCorreo: true
                    }});
                }
            }

            if (payload.action === 'update_system_config') {
                try {
                    const { config } = payload;
                    if (!config) {
                        return jsonResponse(400, { ok: false, error: 'Configuración requerida' });
                    }

                    const { data: existing } = await supabase
                        .from('system_config')
                        .select('id')
                        .limit(1)
                        .single();

                    if (existing) {
                        const { error } = await supabase
                            .from('system_config')
                            .update(config)
                            .eq('id', existing.id);
                        if (error) return jsonResponse(500, { ok: false, error: error.message });
                    } else {
                        const { error } = await supabase
                            .from('system_config')
                            .insert(config);
                        if (error) return jsonResponse(500, { ok: false, error: error.message });
                    }

                    return jsonResponse(200, { ok: true, message: 'Configuración guardada' });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Estadísticas de Base de Datos ──
            if (payload.action === 'get_db_stats') {
                try {
                    // 1. Verificar conexión real con una consulta
                    let connected = false;
                    try {
                        const { error: pingError } = await supabase
                            .from('clientes')
                            .select('id')
                            .limit(1);
                        connected = !pingError;
                    } catch (e) {
                        connected = false;
                    }

                    if (!connected) {
                        return jsonResponse(200, {
                            ok: true,
                            stats: {
                                connected: false,
                                estado: 'Sin conexión',
                                proveedor: 'Supabase PostgreSQL',
                                tableCount: null,
                                dbSize: null,
                                totalRecords: null,
                                counts: {}
                            }
                        });
                    }

                    // 2. Contar tablas del usuario desde information_schema
                    let tableCount = null;
                    try {
                        const { data: tableData, error: tableError } = await supabase
                            .rpc('count_user_tables');
                        if (!tableError && tableData !== null && tableData !== undefined) {
                            tableCount = parseInt(tableData) || 0;
                        }
                    } catch (e) {
                        // RPC no existe, no hay fallback hardcodeado
                        tableCount = null;
                    }

                    // 3. Obtener tamaño de la BD
                    let dbSize = null;
                    try {
                        const { data: sizeData, error: sizeError } = await supabase
                            .rpc('get_db_size');
                        if (!sizeError && sizeData) {
                            dbSize = sizeData;
                        }
                    } catch (e) {
                        // RPC no existe, no hay fallback
                        dbSize = null;
                    }

                    // 4. Contar registros de todas las tablas funcionales conocidas
                    const functionalTables = [
                        'clientes', 'procesos', 'detalle_proceso',
                        'informes_ensayo_ac', 'marcaciones', 'ensayos',
                        'cotizaciones', 'empresa_config', 'system_config'
                    ];
                    let totalRecords = 0;
                    const counts = {};

                    for (const table of functionalTables) {
                        try {
                            const { count, error } = await supabase
                                .from(table)
                                .select('*', { count: 'exact', head: true });
                            if (!error) {
                                counts[table] = count || 0;
                                totalRecords += (count || 0);
                            }
                        } catch (e) {
                            // Tabla no existe o sin permisos, se omite
                        }
                    }

                    return jsonResponse(200, {
                        ok: true,
                        stats: {
                            connected: true,
                            estado: 'Conectado',
                            proveedor: 'Supabase PostgreSQL',
                            tableCount,
                            dbSize,
                            totalRecords,
                            counts
                        }
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Estadísticas de Storage ──
            if (payload.action === 'get_storage_stats') {
                try {
                    const { data: buckets, error: bucketsError } = await supabase
                        .storage
                        .listBuckets();

                    if (bucketsError) {
                        return jsonResponse(200, {
                            ok: true,
                            storage: {
                                usedMB: null,
                                totalMB: null,
                                percentage: null,
                                buckets: [],
                                lastBackup: null,
                                error: 'No se pudieron listar los buckets'
                            }
                        });
                    }

                    let totalSizeBytes = 0;
                    const bucketStats = [];

                    for (const bucket of (buckets || [])) {
                        try {
                            const { data: files } = await supabase
                                .storage
                                .from(bucket.name)
                                .list('', { limit: 1000 });

                            let bucketSize = 0;
                            if (files) {
                                for (const file of files) {
                                    bucketSize += file.metadata?.size || 0;
                                }
                            }
                            totalSizeBytes += bucketSize;
                            bucketStats.push({
                                name: bucket.name,
                                sizeMB: parseFloat((bucketSize / (1024 * 1024)).toFixed(2)),
                                files: files?.length || 0
                            });
                        } catch (e) {
                            bucketStats.push({ name: bucket.name, sizeMB: 0, files: 0, error: true });
                        }
                    }

                    const usedMB = parseFloat((totalSizeBytes / (1024 * 1024)).toFixed(2));

                    // Buscar último respaldo (solo si el bucket existe)
                    let lastBackup = null;
                    let hasBackupBucket = false;
                    try {
                        const { data: backupFiles, error: backupErr } = await supabase
                            .storage
                            .from('backups')
                            .list('', { limit: 1, sortBy: { column: 'created_at', order: 'desc' } });
                        if (!backupErr && backupFiles && backupFiles.length > 0) {
                            lastBackup = backupFiles[0].created_at;
                            hasBackupBucket = true;
                        } else if (!backupErr) {
                            hasBackupBucket = true;
                        }
                    } catch (e) {
                        hasBackupBucket = false;
                    }

                    return jsonResponse(200, {
                        ok: true,
                        storage: {
                            usedMB,
                            totalMB: null,
                            percentage: null,
                            buckets: bucketStats,
                            lastBackup,
                            hasBackupBucket
                        }
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Crear Backup ──
            if (payload.action === 'create_backup') {
                try {
                    const backupData = {
                        fecha: new Date().toISOString(),
                        tablas: {}
                    };

                    const tablesToBackup = ['clientes', 'procesos', 'detalle_proceso', 'informes_ensayo_ac', 'marcaciones', 'ensayos'];

                    for (const table of tablesToBackup) {
                        try {
                            const { data, error } = await supabase
                                .from(table)
                                .select('*');
                            if (!error) {
                                backupData.tablas[table] = data;
                            }
                        } catch (e) {
                            backupData.tablas[table] = [];
                        }
                    }

                    // Guardar en storage
                    const fileName = `backup_${new Date().toISOString().slice(0, 10)}_${Date.now()}.json`;
                    const backupJson = JSON.stringify(backupData);

                    const { error: uploadError } = await supabase
                        .storage
                        .from('backups')
                        .upload(fileName, backupJson, {
                            contentType: 'application/json',
                            upsert: false
                        });

                    if (uploadError) {
                        // Si el bucket no existe, crearlo
                        try {
                            await supabase.storage.createBucket('backups', { public: false });
                            await supabase.storage
                                .from('backups')
                                .upload(fileName, backupJson, {
                                    contentType: 'application/json',
                                    upsert: false
                                });
                        } catch (e) {
                            return jsonResponse(500, { ok: false, error: 'No se pudo crear el backup: ' + e.message });
                        }
                    }

                    return jsonResponse(200, {
                        ok: true,
                        message: 'Backup creado exitosamente',
                        fileName,
                        size: (backupJson.length / 1024).toFixed(2) + ' KB',
                        tables: Object.keys(backupData.tablas).length
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Restaurar Backup ──
            if (payload.action === 'restore_backup') {
                try {
                    const { fileName } = payload;
                    if (!fileName) {
                        return jsonResponse(400, { ok: false, error: 'Nombre del archivo requerido' });
                    }

                    // Descargar backup
                    const { data: fileData, error: downloadError } = await supabase
                        .storage
                        .from('backups')
                        .download(fileName);

                    if (downloadError) {
                        return jsonResponse(500, { ok: false, error: 'Error descargando backup: ' + downloadError.message });
                    }

                    const backupText = await fileData.text();
                    const backupData = JSON.parse(backupText);

                    let restored = 0;
                    for (const [table, records] of Object.entries(backupData.tablas || {})) {
                        if (records && records.length > 0) {
                            try {
                                // Eliminar registros existentes
                                await supabase.from(table).delete().neq('id', records[0].id || '');
                                // Insertar registros del backup
                                const { error } = await supabase.from(table).insert(records);
                                if (!error) restored += records.length;
                            } catch (e) {
                                // Continuar con siguiente tabla
                            }
                        }
                    }

                    return jsonResponse(200, {
                        ok: true,
                        message: `Backup restaurado: ${restored} registros recuperados`,
                        restored
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Exportar Datos ──
            if (payload.action === 'export_data') {
                try {
                    const exportData = {
                        fecha: new Date().toISOString(),
                        sistema: 'HighTest Admin Panel',
                        datos: {}
                    };

                    const tablesToExport = ['clientes', 'procesos', 'detalle_proceso', 'informes_ensayo_ac', 'marcaciones', 'ensayos'];

                    for (const table of tablesToExport) {
                        try {
                            const { data, error } = await supabase
                                .from(table)
                                .select('*');
                            if (!error) {
                                exportData.datos[table] = data;
                            }
                        } catch (e) {
                            exportData.datos[table] = [];
                        }
                    }

                    const csvContent = JSON.stringify(exportData, null, 2);

                    return jsonResponse(200, {
                        ok: true,
                        data: exportData,
                        size: (csvContent.length / 1024).toFixed(2) + ' KB'
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Listar Backups ──
            if (payload.action === 'list_backups') {
                try {
                    const { data: files, error } = await supabase
                        .storage
                        .from('backups')
                        .list('', { limit: 20, sortBy: { column: 'created_at', order: 'desc' } });

                    if (error) {
                        return jsonResponse(200, { ok: true, backups: [] });
                    }

                    const backups = (files || []).map(f => ({
                        name: f.name,
                        size: f.metadata?.size || 0,
                        created: f.created_at
                    }));

                    return jsonResponse(200, { ok: true, backups });
                } catch (err) {
                    return jsonResponse(200, { ok: true, backups: [] });
                }
            }

            // ── Restaurar Backup ──
            if (payload.action === 'restore_backup') {
                try {
                    const { data: files, error: listErr } = await supabase
                        .storage
                        .from('backups')
                        .list('', { limit: 20, sortBy: { column: 'created_at', order: 'desc' } });

                    if (listErr || !files || files.length === 0) {
                        return jsonResponse(200, { ok: true, backups: [], message: 'No hay respaldos disponibles' });
                    }

                    const backups = files.map(f => ({
                        name: f.name,
                        size: f.metadata?.size || 0,
                        created: f.created_at
                    }));

                    return jsonResponse(200, { ok: true, backups });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Exportar Datos ──
            if (payload.action === 'export_data') {
                try {
                    const tables = ['clientes', 'procesos', 'detalle_proceso', 'informes_ensayo_ac', 'marcaciones', 'ensayos', 'cotizaciones'];
                    const exportObj = { exported_at: new Date().toISOString(), tables: {} };

                    for (const tbl of tables) {
                        const { data, error } = await supabase.from(tbl).select('*').limit(5000);
                        if (!error) exportObj.tables[tbl] = data || [];
                    }

                    return jsonResponse(200, { ok: true, data: exportObj });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            // ── Reportes Stats ──
            if (payload.action === 'get_reportes_stats') {
                try {
                    const { desde, hasta } = payload;

                    // Query base (fetchAllPaged: recorre los filtros de fecha en bloques
                    // de 1000 filas; sin esto, al pasar de 1000 procesos el reporte se
                    // quedaba con datos incompletos)
                    const buildQuery = () => {
                        let q = supabase.from('procesos_acreditados').select('*');
                        if (desde) q = q.gte('fecha_recepcion', desde);
                        if (hasta) q = q.lte('fecha_recepcion', hasta);
                        return q;
                    };
                    const procesos = await fetchAllPaged(buildQuery);

                    const total = (procesos || []).length;

                    const completados = (procesos || []).filter(p =>
                        p.estado && (p.estado.toLowerCase().includes('completado') || p.estado.toLowerCase().includes('entregado') || p.estado.toLowerCase().includes('finalizado'))
                    ).length;

                    const enProceso = total - completados;

                    // Ingresos estimados (si existe campo valor)
                    let ingresos = 0;
                    (procesos || []).forEach(p => {
                        if (p.valor) ingresos += Number(p.valor) || 0;
                    });

                    // Procesos por cliente
                    const porCliente = {};
                    (procesos || []).forEach(p => {
                        const cliente = p.cliente || 'Sin cliente';
                        porCliente[cliente] = (porCliente[cliente] || 0) + 1;
                    });

                    const topClientes = Object.entries(porCliente)
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 10)
                        .map(([cliente, count]) => ({ cliente, count }));

                    // Procesos por mes
                    const porMes = {};
                    (procesos || []).forEach(p => {
                        if (p.fecha_recepcion) {
                            const mes = p.fecha_recepcion.slice(0, 7);
                            porMes[mes] = (porMes[mes] || 0) + 1;
                        }
                    });

                    const timeline = Object.entries(porMes)
                        .sort((a, b) => a[0].localeCompare(b[0]))
                        .map(([mes, count]) => ({ mes, count }));

                    // Tiempos de entrega (días entre fecha_recepcion y fecha_entrega)
                    let tiemposEntrega = [];
                    (procesos || []).forEach(p => {
                        if (p.fecha_recepcion && p.fecha_entrega) {
                            const inicio = new Date(p.fecha_recepcion);
                            const fin = new Date(p.fecha_entrega);
                            const dias = Math.ceil((fin - inicio) / (1000 * 60 * 60 * 24));
                            if (dias >= 0) tiemposEntrega.push(dias);
                        }
                    });

                    const promedioEntrega = tiemposEntrega.length > 0
                        ? (tiemposEntrega.reduce((a, b) => a + b, 0) / tiemposEntrega.length).toFixed(1)
                        : null;

                    // Ensayos realizados (contar ensayos asociados)
                    const ensayosRealizados = (procesos || []).reduce((sum, p) => sum + (p.num_ensayos || 0), 0);

                    return jsonResponse(200, {
                        ok: true,
                        stats: {
                            total,
                            completados,
                            enProceso,
                            ingresos,
                            topClientes,
                            timeline,
                            promedioEntrega,
                            ensayosRealizados
                        }
                    });
                } catch (err) {
                    return jsonResponse(500, { ok: false, error: err.message });
                }
            }

            return jsonResponse(400, { ok: false, error: 'Acción no soportada' });
        } catch (err) {
            return jsonResponse(500, { ok: false, error: err.message });
        }
    }

    return jsonResponse(404, { error: 'Ruta no encontrada' });
};