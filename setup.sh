#!/bin/sh
# Creates .env with a fresh TURN secret. Safe to run again.
set -eu
cd "$(dirname "$0")"
if [ -e .env ]; then
  echo ".env already exists, leaving it alone."
  exit 0
fi
secret=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
umask 077
sed "s/^TURN_SECRET=.*/TURN_SECRET=$secret/" .env.example > .env
echo "Created .env. Next: docker compose up -d --build"
