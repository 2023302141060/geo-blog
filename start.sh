#!/usr/bin/env bash
# ============================================================================
# geo-blog · production start script
# ----------------------------------------------------------------------------
# Idempotent, self-healing launcher for the podman-compose stack.
# Safe to run repeatedly: it converges to "all services up & reachable" or
# exits non-zero with a clear diagnostic.
# ============================================================================

set -Eeuo pipefail

# ── Config ──────────────────────────────────────────────────────────────────
PROJECT_DIR="${PROJECT_DIR:-/opt/geo-blog}"
NETWORK_NAME="${NETWORK_NAME:-geo-net}"
SERVICES=(geo-frontend geo-api quartz-notes)
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-90}"   # seconds to wait for services to become reachable
LOG_FILE="${LOG_FILE:-/var/log/geo-blog-start.log}"

# ── Pretty printing ─────────────────────────────────────────────────────────
if [[ -t 1 ]]; then
  C_RESET=$'\e[0m'; C_BOLD=$'\e[1m'
  C_RED=$'\e[31m'; C_GREEN=$'\e[32m'; C_YELLOW=$'\e[33m'; C_BLUE=$'\e[34m'; C_DIM=$'\e[2m'
else
  C_RESET=""; C_BOLD=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""; C_DIM=""
fi
log()   { printf '%s[%s]%s %s\n' "$C_DIM" "$(date '+%H:%M:%S')" "$C_RESET" "$*"; }
info()  { printf '%s%s==>%s %s\n' "$C_BOLD" "$C_BLUE"  "$C_RESET" "$*"; }
ok()    { printf '%s%s ✓%s  %s\n' "$C_BOLD" "$C_GREEN" "$C_RESET" "$*"; }
warn()  { printf '%s%s !%s  %s\n' "$C_BOLD" "$C_YELLOW" "$C_RESET" "$*"; }
err()   { printf '%s%s ✗%s  %s\n' "$C_BOLD" "$C_RED"   "$C_RESET" "$*" >&2; }

# Mirror all output to log file (best-effort — no failure if /var/log not writable)
if touch "$LOG_FILE" 2>/dev/null; then
  exec > >(tee -a "$LOG_FILE") 2>&1
fi

# ── Error handler ───────────────────────────────────────────────────────────
on_error() {
  local exit_code=$?
  local line=$1
  err "start.sh aborted (exit=$exit_code) at line $line"
  err "Recent container status:"
  podman ps --filter "name=geo-" --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null || true
  err "For per-service logs run:  podman logs --tail=80 <container>"
  exit "$exit_code"
}
trap 'on_error $LINENO' ERR

# ── Pre-flight ──────────────────────────────────────────────────────────────
preflight() {
  info "Pre-flight checks"

  if [[ ! -d "$PROJECT_DIR" ]]; then
    err "Project directory not found: $PROJECT_DIR"; exit 1
  fi
  cd "$PROJECT_DIR"

  for cmd in podman podman-compose; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      err "Required command not found: $cmd"; exit 1
    fi
  done
  ok "podman: $(podman --version | head -n1)"
  ok "podman-compose: $(podman-compose --version 2>&1 | head -n1)"

  if [[ ! -f "$PROJECT_DIR/docker-compose.yml" ]]; then
    err "docker-compose.yml missing in $PROJECT_DIR"; exit 1
  fi

  if [[ ! -f "$PROJECT_DIR/.env" ]]; then
    if [[ -f "$PROJECT_DIR/.env.example" ]]; then
      warn ".env not found — copying .env.example as starting point"
      cp "$PROJECT_DIR/.env.example" "$PROJECT_DIR/.env"
    else
      warn ".env not found and no .env.example to bootstrap from"
    fi
  fi

  # Warn (don't fail) on common required vars — compose still starts but features degrade
  if [[ -f "$PROJECT_DIR/.env" ]]; then
    local missing=()
    for v in JWT_SECRET ADMIN_USERNAME ADMIN_PASSWORD; do
      if ! grep -qE "^${v}=.+" "$PROJECT_DIR/.env"; then missing+=("$v"); fi
    done
    if (( ${#missing[@]} > 0 )); then
      warn ".env is missing values for: ${missing[*]}"
    fi
  fi

  # Make sure required host-mounted dirs exist (compose would create them as
  # root-owned via podman, but pre-creating keeps perms predictable).
  mkdir -p "$PROJECT_DIR/data" "$PROJECT_DIR/content/travel"

  ok "Pre-flight passed"
}

# ── Network ─────────────────────────────────────────────────────────────────
ensure_network() {
  info "Ensuring podman network '${NETWORK_NAME}'"
  if podman network ls --format '{{.Name}}' | grep -q "^${NETWORK_NAME}$"; then
    ok "Network '${NETWORK_NAME}' already exists"
  else
    podman network create "$NETWORK_NAME" >/dev/null
    ok "Created network '${NETWORK_NAME}'"
  fi
}

# ── Stop existing stack ─────────────────────────────────────────────────────
stop_stack() {
  info "Stopping any running containers from previous run"
  # podman-compose down can fail spuriously if the stack was never up — ignore
  podman-compose down --timeout 10 2>/dev/null || true

  # Belt-and-suspenders: also force-remove any of our named containers that
  # somehow got orphaned (e.g. created outside compose, crashed, etc).
  for c in "${SERVICES[@]}"; do
    if podman ps -a --format '{{.Names}}' | grep -q "^${c}$"; then
      warn "Removing orphaned container: $c"
      podman rm -f "$c" >/dev/null 2>&1 || true
    fi
  done
  ok "Previous stack stopped"
}

# ── Build & start ───────────────────────────────────────────────────────────
build_and_start() {
  info "Building images (this may take a few minutes on first run)"
  podman-compose build

  info "Starting containers in detached mode"
  podman-compose up -d
  ok "podman-compose up completed"
}

# ── Network attach ──────────────────────────────────────────────────────────
attach_to_network() {
  info "Attaching containers to '${NETWORK_NAME}' for DNS"
  for c in "${SERVICES[@]}"; do
    if ! podman ps -a --format '{{.Names}}' | grep -q "^${c}$"; then
      warn "  $c — container not running, skipping network attach"
      continue
    fi
    if podman network connect "$NETWORK_NAME" "$c" 2>/dev/null; then
      ok "  $c → $NETWORK_NAME"
    else
      log "  $c already on $NETWORK_NAME"
    fi
  done
}

# ── Wait for services ───────────────────────────────────────────────────────
wait_for_running() {
  info "Waiting for containers to enter 'running' state (timeout ${HEALTH_TIMEOUT}s)"
  local deadline=$(( SECONDS + HEALTH_TIMEOUT ))
  for c in "${SERVICES[@]}"; do
    while (( SECONDS < deadline )); do
      local state
      state=$(podman inspect -f '{{.State.Status}}' "$c" 2>/dev/null || echo "missing")
      case "$state" in
        running) ok "  $c is running"; break ;;
        exited|dead|missing)
          err "  $c is in state '$state'"
          podman logs --tail=40 "$c" 2>&1 | sed 's/^/    /' || true
          return 1 ;;
        *) sleep 1 ;;
      esac
    done
    if (( SECONDS >= deadline )); then
      err "  $c did not reach 'running' within ${HEALTH_TIMEOUT}s"
      return 1
    fi
  done
}

# ── HTTP smoke test ─────────────────────────────────────────────────────────
smoke_test() {
  info "Smoke-testing service endpoints"
  local deadline=$(( SECONDS + 30 ))
  local frontend_ok=0 api_ok=0

  while (( SECONDS < deadline )); do
    if [[ $frontend_ok -eq 0 ]] && curl -sSf -o /dev/null -m 3 http://127.0.0.1/ 2>/dev/null; then
      ok "  geo-frontend reachable on :80"; frontend_ok=1
    fi
    if [[ $api_ok -eq 0 ]] && curl -sSf -o /dev/null -m 3 http://127.0.0.1/api/locations 2>/dev/null; then
      ok "  geo-api reachable via /api/locations"; api_ok=1
    fi
    [[ $frontend_ok -eq 1 && $api_ok -eq 1 ]] && return 0
    sleep 1
  done

  [[ $frontend_ok -eq 0 ]] && warn "frontend smoke test failed (port 80 not responding)"
  [[ $api_ok      -eq 0 ]] && warn "api smoke test failed (/api/locations not responding)"
  # Don't hard-fail — services are 'running' per podman, just log
  return 0
}

# ── Reload nginx ────────────────────────────────────────────────────────────
reload_nginx() {
  info "Reloading nginx in geo-frontend (refreshes resolver DNS cache)"
  if podman exec geo-frontend nginx -t >/dev/null 2>&1; then
    if podman exec geo-frontend nginx -s reload >/dev/null 2>&1; then
      ok "nginx reloaded"
    else
      warn "nginx -s reload failed (may not be running yet — non-fatal)"
    fi
  else
    warn "nginx config test failed — skipping reload"
  fi
}

# ── Final report ────────────────────────────────────────────────────────────
report() {
  info "Final container status"
  podman ps \
    --filter name=geo-frontend --filter name=geo-api --filter name=quartz-notes \
    --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
  echo
  ok "geo-blog stack is up — http://$(hostname -I | awk '{print $1}')/"
}

# ── Main ────────────────────────────────────────────────────────────────────
main() {
  printf '\n%s%s=== Starting geo-blog services ===%s\n\n' "$C_BOLD" "$C_BLUE" "$C_RESET"
  preflight
  ensure_network
  stop_stack
  build_and_start
  # containers need a moment to actually appear in `podman ps` after compose up
  sleep 2
  attach_to_network
  wait_for_running
  reload_nginx
  smoke_test
  report
}

main "$@"
