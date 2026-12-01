#!/bin/bash
set -e
cd "$(dirname "$0")/.."

echo ""
echo "  AeroMap - drone mapping on your own computer"
echo ""

if ! command -v node > /dev/null 2>&1; then
    echo "[ERROR] Node.js is not installed. Install the LTS version from https://nodejs.org"
    exit 1
fi

if [ ! -d node_modules ]; then
    echo "First run: installing dependencies. This takes a minute..."
    npm install
fi

if [ ! -f dist/index.cjs ]; then
    echo "Building AeroMap..."
    npm run build
fi

export PORT="${PORT:-5000}"
export NODE_ENV=production
export AEROMAP_OPEN=1

echo "AeroMap opens in your browser at http://localhost:$PORT"
echo "Press Ctrl+C to stop."
echo ""
exec node dist/index.cjs
