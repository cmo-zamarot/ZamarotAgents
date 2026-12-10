#!/usr/bin/env bash
# קריאה ל־API של צמרת בשם שמעון המייעל (מייעל תהליכי עבודה).
#   scripts/shimon.sh '{"action":"me"}'      או   scripts/shimon.sh @payload.json
# המפתח של שמעון שמור כסוד רשת של הסביבה ל־c.zamarotgroup.co.il (כותרת X-Api-Key), והפרוקסי מזריק אותו.
# לא שומרים מפתח בריפו ולא מדפיסים אותו.
set -euo pipefail
URL="https://c.zamarotgroup.co.il/api/apps/6ad66dc9b84e0b844217b719/functions/agent-api"
body="${1:?usage: shimon.sh '<json body>' | @file.json}"
[[ "$body" == @* ]] && body="$(cat "${body#@}")"
curl -sS -X POST "$URL" -H "Content-Type: application/json" -H "X-Api-Key: ${ZAMERET_API_KEY:-proxy-injected}" --data-binary "$body"
