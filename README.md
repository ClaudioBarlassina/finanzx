# FinanzX

**FinanzX** es una app web (PWA) para organizar las finanzas del hogar: gastos, ingresos y compromisos mensuales, con cuentas y datos compartidos por hogar.

## Funciones

- Registro e inicio de sesión (sesión por cookie).
- Hogares compartidos mediante código de invitación.
- Compromisos (únicos, en cuotas o recurrentes) y seguimiento de pagos por mes.
- Movimientos de ingreso/gasto por categoría.
- Importación/sincronización de datos locales a la cuenta.
- Funciona como PWA (instalable) y guarda caché local para uso offline.

## Requisitos

- Node.js >= 20
- Una base de datos MongoDB (por ejemplo MongoDB Atlas)

## Configuración

1. Instalá dependencias:

   ```bash
   npm install
   ```

2. Creá un archivo `.env` en la raíz (podés copiar `.env.example`):

   ```env
   PORT=4173
   HOST=0.0.0.0
   MONGODB_URI=mongodb+srv://<usuario>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
   MONGODB_DB=finanzx
   ```

   - `MONGODB_URI`: cadena de conexión de MongoDB (Atlas o propia).
   - `MONGODB_DB`: nombre de la base de datos. Podés usar `finanzx` (recomendado) o el que prefieras.

## Ejecutar

```bash
npm start
```

La app queda disponible en `http://localhost:4173` (o el puerto configurado).

## Tests

```bash
npm test
```

## Deploy

- Configurá las variables de entorno (`PORT`, `HOST`, `MONGODB_URI`, `MONGODB_DB`) en tu plataforma.
- El servidor escucha en `0.0.0.0` por defecto, apto para contenedores/plataformas de hosting.
- Usá una base MongoDB persistente (Atlas recomendado). No se usa base en memoria.

## Estructura

- `server.js` — servidor HTTP y API.
- `db.js` — conexión a MongoDB e índices/consultas.
- `auth.js` — hash de contraseñas, sesiones y códigos de invitación.
- `client.js`, `index.html`, `styles.css` — frontend.
- `sw.js`, `manifest.webmanifest` — PWA/offline.
- `tests/` — tests con el runner nativo de Node.

## Notas

- No subas tu `.env` al repositorio (ya está ignorado en `.gitignore`).
- La base de datos recomendada para este proyecto se llama `finanzx`.
