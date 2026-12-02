# Despliegue de Raspadita San Pedro

La función administrativa se encuentra en `supabase/functions/raspadita-admin/index.ts`.
El workflow manual `.github/workflows/deploy-raspadita-admin.yml` publica esa función en Supabase y carga el hash del PIN desde secretos de GitHub.

## Configuración única requerida

En GitHub, abrí **Settings → Secrets and variables → Actions → New repository secret** y creá estos tres secretos:

- `SUPABASE_ACCESS_TOKEN`: token personal de acceso de Supabase. Crealo desde el panel de Supabase en Account → Access Tokens. No lo pegues en el código ni en el chat.
- `SUPABASE_PROJECT_REF`: identificador del proyecto. Para este proyecto es `qnnbqkgtndpvkswcfjgv`.
- `ADMIN_PIN_HASH`: hash SHA-256 del nuevo PIN de administrador. Usá un PIN nuevo y difícil de adivinar; no guardes el PIN en GitHub, en el código ni en este archivo. Guardá el hash directamente como secreto.

No publiques ni compartas capturas que muestren los valores de los secretos.

## Publicar

1. Abrí **Actions** en el repositorio.
2. Elegí **Deploy Raspadita Admin Edge Function**.
3. Tocá **Run workflow** y esperá el resultado verde.
4. Abrí el panel: `https://jsaucedoamarilla-cyber.github.io/raspadita-spy/san-pedro/admin.html`.

El workflow usa `--no-verify-jwt` porque el panel valida el acceso con su sesión administrativa propia. La función sigue exigiendo el PIN y la sesión antes de permitir operaciones administrativas.

## Importante

- El workflow no crea tablas ni borra datos. Preserva la base existente.
- Supabase debe tener las tablas que usa la función: `raspadita_admin_login_attempts`, `raspadita_admin_sessions`, `raspadita_sellers`, `raspadita_seller_assignments`, `raspadita_seller_remittances`, `raspadita_admin_events`, `raspadita_tickets` y `raspadita_ticket_links`, además de las tablas consultadas por los módulos de ruleta y seguimiento.
- Si falta alguna tabla o columna, el panel mostrará un error de base de datos. No se debe ejecutar un SQL genérico que pueda sobrescribir el inventario de 5.000 boletas.
- Los valores de `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` los proporciona el entorno de Edge Functions de Supabase; nunca deben incluirse en archivos públicos del sitio.
