#!/bin/sh
set -eu

export PORT="${PORT:-80}"
export API_UPSTREAM="${API_UPSTREAM:-http://api:5000}"

if [ -f /proc/net/if_inet6 ]; then
  export NGINX_LISTEN_IPV6="listen [::]:${PORT};"
else
  export NGINX_LISTEN_IPV6=""
fi

if [ -z "${NGINX_RESOLVER:-}" ]; then
  NS="$(awk '/^nameserver[[:space:]]+/ { print $2; exit }' /etc/resolv.conf 2>/dev/null || true)"
  case "$NS" in
    *:*)
      export NGINX_RESOLVER="[${NS}] valid=10s"
      ;;
    "")
      export NGINX_RESOLVER="127.0.0.11 valid=10s ipv6=off"
      ;;
    *)
      case "$API_UPSTREAM" in
        *.railway.internal*)
          export NGINX_RESOLVER="${NS} valid=10s"
          ;;
        *)
          export NGINX_RESOLVER="${NS} valid=10s ipv6=off"
          ;;
      esac
      ;;
  esac
fi

echo "[Teltech Web] Starting Nginx on port ${PORT} -> API_UPSTREAM=${API_UPSTREAM} (resolver: ${NGINX_RESOLVER})"
envsubst '${PORT} ${API_UPSTREAM} ${NGINX_RESOLVER} ${NGINX_LISTEN_IPV6}' \
  < /etc/nginx/nginx.conf.template \
  > /etc/nginx/nginx.conf

exec nginx -g "daemon off;"
