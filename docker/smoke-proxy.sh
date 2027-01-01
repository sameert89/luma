#!/usr/bin/env bash
# Exercise the published image over genuine HTTPS with a separate TLS terminator.
set -euo pipefail
temp=$(mktemp -d)
cleanup() {
    docker rm -f luma-proxy-test luma-proxy-backend >/dev/null 2>&1 || true
    docker network rm luma-proxy-smoke >/dev/null 2>&1 || true
    rm -rf "$temp"
}
trap cleanup EXIT
docker network create --subnet 172.31.251.0/24 luma-proxy-smoke >/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -addext subjectAltName=DNS:localhost -keyout "$temp/key.pem" -out "$temp/cert.pem" 2>/dev/null
cat > "$temp/default.conf" <<'NGINX'
server {
    listen 443 ssl;
    ssl_certificate /etc/nginx/test/cert.pem;
    ssl_certificate_key /etc/nginx/test/key.pem;
    location / {
        proxy_pass http://luma-proxy-backend:5080;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_buffering off;
    }
}
NGINX
docker run -d --name luma-proxy-backend --network luma-proxy-smoke \
    --ip 172.31.251.3 -p 127.0.0.1:5081:5080 \
    -e LUMA_FORWARD_HEADERS=true -e LUMA_TRUSTED_PROXIES=172.31.251.2 \
    -e LUMA_PUBLIC_ORIGIN=https://localhost:5443 luma:smoke >/dev/null
docker run -d --name luma-proxy-test --network luma-proxy-smoke \
    --ip 172.31.251.2 -p 127.0.0.1:5443:443 \
    -v "$temp/default.conf:/etc/nginx/conf.d/default.conf:ro" \
    -v "$temp:/etc/nginx/test:ro" nginx:alpine >/dev/null
base=https://localhost:5443
for attempt in $(seq 1 60); do
    if curl --cacert "$temp/cert.pem" --fail --silent "$base/healthz" >/dev/null; then break; fi
    sleep 2
done
# Coolify probes the backend from inside its container, even with TLS at the proxy.
test "$(docker exec luma-proxy-backend curl --silent --show-error --max-time 5 \
    --output /dev/null --write-out '%{http_code}' http://127.0.0.1:5080/healthz)" = 204
request() { curl --cacert "$temp/cert.pem" --silent --show-error "$@"; }
request --fail "$base/api/auth/profile" | python3 -c 'import json,sys; assert json.load(sys.stdin)["setupRequired"]'
test "$(request -o /dev/null -w '%{http_code}' "$base/api/status")" = 401
# A direct request from an untrusted Docker peer cannot spoof HTTPS.
test "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: localhost:5443' \
    -H 'X-Forwarded-Proto: https' -H 'X-Forwarded-For: 127.0.0.1' \
    http://127.0.0.1:5081/api/auth/profile)" = 403
code=$(docker logs luma-proxy-backend 2>&1 | sed -n 's/.*administrator setup code (expires in 10 minutes): //p' | tail -1)
test "${#code}" = 16
request --fail -D "$temp/headers" -c "$temp/cookies" -o /dev/null \
    -H 'Content-Type: application/json' -H "Origin: $base" \
    --data "{\"code\":\"$code\",\"username\":\"test-admin\",\"password\":\"Test!Pass123\"}" "$base/api/auth/recover"
grep -qi '^set-cookie: __Host-luma_session=.*secure.*httponly' "$temp/headers"
request --fail -b "$temp/cookies" "$base/api/auth/profile" | python3 -c 'import json,sys; assert json.load(sys.stdin)["authenticated"]'
request --fail -b "$temp/cookies" "$base/api/status" >/dev/null
request --fail -b "$temp/cookies" -X POST -H "Origin: $base" "$base/api/auth/logout"
test "$(request -b "$temp/cookies" -o /dev/null -w '%{http_code}' "$base/api/status")" = 401
