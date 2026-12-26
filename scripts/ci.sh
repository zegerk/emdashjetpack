#!/usr/bin/env bash
# Local CI (replaces GitHub Actions while Actions credits are unavailable).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

step() {
	printf '\n==> %s\n' "$1"
}

step "validate plugin manifests"
pnpm run validate

step "build workspace for Astro and starter checks"
pnpm run build

step "typecheck"
pnpm run typecheck

step "lint"
pnpm exec vp lint

step "test (workerd / plugin-test)"
pnpm run test

step "validate registry bundles"
pnpm run validate:bundles

step "smoke test generated starter"
pnpm run test:starter

printf '\n✔ Local CI passed\n'