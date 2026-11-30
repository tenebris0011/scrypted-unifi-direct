#!/bin/sh
# Try the camera's local login in several shapes and report which one it
# accepts. Prints HTTP status, cookie NAMES (never values) and a short body
# excerpt. Usage: scripts/probe-login.sh <camera-ip> [username] [password]
set -u
IP="${1:?usage: $0 <camera-ip> [username] [password]}"
U="${2:-ubnt}"
P="${3:-ubnt}"
B="https://$IP"
J="{\"username\":\"$U\",\"password\":\"$P\"}"
HDRS=$(mktemp); BODY=$(mktemp)
trap 'rm -f "$HDRS" "$BODY"' EXIT

show() {
    label="$1"; shift
    code=$(curl -sk -m 10 -o "$BODY" -D "$HDRS" -w '%{http_code}' "$@")
    cookies=$(grep -i '^set-cookie:' "$HDRS" | sed -E 's/^[Ss]et-[Cc]ookie: *([^=]+)=.*/\1/' | tr '\n' ' ')
    excerpt=$(head -c 160 "$BODY" | tr '\n\r' '  ')
    printf '%-38s HTTP %s  cookies: [%s]\n    body: %s\n' "$label" "$code" "$cookies" "$excerpt"
}

echo "== camera $IP =="
show "GET / (UI page)" "$B/"
grep -i '^server:' "$HDRS" | head -1
show "POST /api/1.1/login json (current)" -X POST -H 'Content-Type: application/json' --data "$J" "$B/api/1.1/login"
show "  + Origin/Referer/XHR headers" -X POST -H 'Content-Type: application/json' \
    -H "Origin: $B" -H "Referer: $B/" -H 'X-Requested-With: XMLHttpRequest' --data "$J" "$B/api/1.1/login"
show "POST /api/1.1/login form-encoded" -X POST --data-urlencode "username=$U" --data-urlencode "password=$P" "$B/api/1.1/login"
show "POST /api/auth/login json" -X POST -H 'Content-Type: application/json' --data "$J" "$B/api/auth/login"
show "POST /api/login json" -X POST -H 'Content-Type: application/json' --data "$J" "$B/api/login"
show "GET /api/1.1/status basic-auth" -u "$U:$P" "$B/api/1.1/status"
