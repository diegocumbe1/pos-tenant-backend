#!/usr/bin/env bash
# Carga un caso de soporte (archivo .sql de esta carpeta) en PRODUCCIÓN.
# Lee DIRECT_URL de .env (prod), muestra el host y pide confirmación.
#
#   Uso (desde la raíz del backend):
#     ./scripts/support-cases/run-prod.sh scripts/support-cases/2026-12-18-ruta43-inventario.sql
set -euo pipefail

SQL_FILE="${1:-}"
if [[ -z "${SQL_FILE}" || ! -f "${SQL_FILE}" ]]; then
  echo "✗ Indica el archivo .sql a cargar" >&2
  exit 1
fi
if [[ ! -f .env ]]; then
  echo "✗ No encuentro .env en $(pwd)" >&2
  exit 1
fi

PROD_DIRECT="$(grep -E '^DIRECT_URL=' .env | head -1 | cut -d= -f2- | tr -d '"'"'"'')"
if [[ -z "${PROD_DIRECT}" ]]; then
  echo "✗ DIRECT_URL no está en .env" >&2
  exit 1
fi
# psql no entiende los parámetros propios de Prisma (?schema=..., pgbouncer, etc.)
PSQL_URL="$(sed -E 's/[?&](schema|pgbouncer|connection_limit)=[^&]*//g' <<< "${PROD_DIRECT}")"
HOST="$(sed -E 's#.*@([^/?]+).*#\1#' <<< "${PROD_DIRECT}")"

echo "→ Archivo: ${SQL_FILE}"
echo "→ Base:    ${HOST}"
read -r -p "¿Cargar en PRODUCCIÓN? (escribe 'si' para continuar): " CONFIRM
if [[ "${CONFIRM}" != "si" ]]; then
  echo "Cancelado."
  exit 0
fi

psql "${PSQL_URL}" -v ON_ERROR_STOP=1 -f "${SQL_FILE}"
echo "✓ Listo"
