#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "${#}:${1:-}" in
  1:workflow-tests)
    if [[ ! -e .git && ! -L .git ]] || ! env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      echo "agent-check.sh: workflow-tests requires a git checkout" >&2
      exit 126
    fi
    node --test .github/scripts/*.test.cjs
    ;;
  *)
    echo "usage: agent-check.sh workflow-tests" >&2
    exit 64
    ;;
esac
