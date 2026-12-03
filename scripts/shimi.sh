#!/usr/bin/env bash
# קריאה ל־API של צמרת בשם שימי (כותב תסריטים).
#   scripts/shimi.sh '{"action":"me"}'      או   scripts/shimi.sh @payload.json
# המפתח של שימי שמור כסוד רשת של הסביבה ל־c.zamarotgroup.co.il, והפרוקסי מזריק אותו.
# לא שומרים מפתח בריפו ולא מדפיסים אותו.
set -euo pipefail
URL="https://c.zamarotgroup.co.il/api/apps/6ad66dc9b84e0b844217b719/functions/agent-api"
body="${1:?usage: shimi.sh '<json body>' | @file.json}"
[[ "$body" == @* ]] && body="$(cat "${body#@}")"
curl -sS -X POST "$URL" -H "Content-Type: application/json" -H "X-Api-Key: ${ZAMERET_API_KEY:-proxy-injected}" --data-binary "$body"
