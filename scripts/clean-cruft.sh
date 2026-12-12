#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

DATA_DIR="${DATA_DIR:-$HOME/.local/share/beansie-bot}"
AGY="${CLI_AGY_PATH:-$HOME/.local/bin/agy}"
AGY_HOME="$HOME/.gemini/antigravity-cli"
KEEP_HOURS=1
BATCH_SIZE=50
SESSION_ID='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

usage() {
  cat <<USAGE
Usage: scripts/clean-cruft.sh [--dry-run] [--data-dir DIR] [--keep-hours N]

Removes state that beansie's CLI providers leave behind on this machine.

  Antigravity CLI   Deletes the saved agy conversations that beansie recorded in
                    <data-dir>/agy-sessions.log, plus their brain folders.
                    Beansie never resumes them.

  --dry-run         Show what would be removed and change nothing.
  --data-dir DIR    Beansie's dataDir. Defaults to \$DATA_DIR or $DATA_DIR.
  --keep-hours N    Skip sessions started in the last N hours, which may still
                    be running. Defaults to $KEEP_HOURS.

Environment: DATA_DIR, CLI_AGY_PATH.
USAGE
}

dry_run=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true ;;
    --data-dir)
      [ "$#" -ge 2 ] || {
        usage >&2
        exit 64
      }
      DATA_DIR="$2"
      shift
      ;;
    --keep-hours)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || {
        usage >&2
        exit 64
      }
      KEEP_HOURS=$((10#$2))
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 64
      ;;
  esac
  shift
done

clean_agy_batch() {
  if "$dry_run"; then
    "$AGY" conversations clean --dry-run "$@"
    return
  fi
  "$AGY" conversations clean --yes "$@"
}

clean_agy() {
  local log="$DATA_DIR/agy-sessions.log"
  if ! "$dry_run" && [ -e "$log" ]; then
    mv "$log" "$log.pending.$$"
  fi
  local sources=("$log".pending.*)
  if "$dry_run" && [ -e "$log" ]; then
    sources+=("$log")
  fi
  if [ "${#sources[@]}" -eq 0 ]; then
    echo "Antigravity CLI: no recorded sessions in $log"
    return
  fi
  if [ ! -x "$AGY" ]; then
    echo "Antigravity CLI: $AGY is not executable; set CLI_AGY_PATH" >&2
    return 1
  fi

  local cutoff=$(($(date +%s) - KEEP_HOURS * 3600))
  local stale=() kept=() orphaned=() missing=0
  local stamp id
  while read -r stamp id; do
    if ! [[ "$stamp" =~ ^[0-9]+$ && "$id" =~ $SESSION_ID ]]; then
      continue
    fi
    if [ "$stamp" -gt "$cutoff" ]; then
      kept+=("$stamp $id")
    elif [ -e "$AGY_HOME/conversations/$id.db" ]; then
      stale+=("$stamp $id")
    elif [ -d "$AGY_HOME/brain/$id" ]; then
      orphaned+=("$stamp $id")
    else
      missing=$((missing + 1))
    fi
  done < <(cat "${sources[@]}")

  local failed=() index entry
  for ((index = 0; index < ${#stale[@]}; index += BATCH_SIZE)); do
    local batch=("${stale[@]:index:BATCH_SIZE}")
    local ids=()
    for entry in "${batch[@]}"; do
      ids+=("${entry#* }")
    done
    if clean_agy_batch "${ids[@]}"; then
      orphaned+=("${batch[@]}")
    else
      failed+=("${batch[@]}")
    fi
  done

  echo "Antigravity CLI: ${#stale[@]} stale, ${#orphaned[@]} brain folders, ${#kept[@]} recent, $missing already gone, ${#failed[@]} failed"
  if "$dry_run"; then
    return
  fi
  for entry in ${orphaned[@]+"${orphaned[@]}"}; do
    rm -rf "${AGY_HOME:?}/brain/${entry#* }" || failed+=("$entry")
  done
  if [ "${#kept[@]}" -gt 0 ] || [ "${#failed[@]}" -gt 0 ]; then
    printf '%s\n' ${kept[@]+"${kept[@]}"} ${failed[@]+"${failed[@]}"} >>"$log"
  fi
  rm -f "${sources[@]}"
  [ "${#failed[@]}" -eq 0 ]
}

clean_agy
