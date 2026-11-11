#!/bin/sh
set -eu
git clone --no-checkout "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git" product
cd product
git checkout --detach "$1"
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix coordinator --ignore-scripts --no-audit --no-fund
npm run format:check
node --test --test-reporter=spec coordinator/*.test.mjs scripts/*.test.mjs
