#!/bin/sh
set -eu
: "${PRODUCT_CHECKOUT_TOKEN:?product checkout token required}"
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git.extraheader"
GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$PRODUCT_CHECKOUT_TOKEN" | base64 | tr -d '\n')"
export GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
unset PRODUCT_CHECKOUT_TOKEN
git clone --no-checkout "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git" product
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
cd product
git checkout --detach "$1"
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix coordinator --ignore-scripts --no-audit --no-fund
npm run format:check
node --test --test-reporter=spec coordinator/*.test.mjs scripts/*.test.mjs
if [ "${CANCELLATION_HOLD:-false}" = true ]; then
  printf 'Run %s.%s phase cancellation-hold (300 seconds)\n' "${GITHUB_RUN_ID:-local}" "${GITHUB_RUN_ATTEMPT:-local}"
  sleep 300
fi
