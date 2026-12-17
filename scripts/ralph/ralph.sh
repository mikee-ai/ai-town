#!/bin/bash
# Ralph Wiggum - Long-running AI agent loop
# Usage: ./ralph.sh [--tool freebuff|claude|amp] [max_iterations]
#
# local patch: `freebuff` engine added (drives the Freebuff CLI through the
# AutoSwarm ACP adapter). Kept as ralph-freebuff-engine.diff next to the clone so
# it survives `git pull`.

set -e

usage() {
  cat <<'USAGE'
usage: ralph.sh [--tool local|freebuff|claude|amp] [max_iterations]
       ralph.sh --status      read-only story report (never runs an iteration)

The loop engine defaults to the first engine that actually exists here:
local (ralph-local.py) -> freebuff (AutoSwarm) -> claude -> amp.
USAGE
}

# Parse arguments
TOOL=""             # empty => auto-select an engine that is installed
MAX_ITERATIONS=10
MODE="run"

while [[ $# -gt 0 ]]; do
  case $1 in
    --tool)
      TOOL="$2"
      shift 2
      ;;
    --tool=*)
      TOOL="${1#*=}"
      shift
      ;;
    --status)
      MODE="status"
      shift
      ;;
    -h|--help)
      MODE="help"
      shift
      ;;
    --*)
      # An unrecognised flag used to be dropped on the floor: `ralph.sh --status`
      # silently became a full 10-iteration run of the default engine. Anything
      # that looks like an option and is not one is now a hard error.
      echo "Error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
    *)
      # Assume it's max_iterations if it's a number
      if [[ "$1" =~ ^[0-9]+$ ]]; then
        MAX_ITERATIONS="$1"
      fi
      shift
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRD_FILE="$SCRIPT_DIR/prd.json"
PROGRESS_FILE="$SCRIPT_DIR/progress.txt"
ARCHIVE_DIR="$SCRIPT_DIR/archive"
LAST_BRANCH_FILE="$SCRIPT_DIR/.last-branch"

# --- read-only modes: must never touch prd/progress/.last-branch or run a tool
if [[ "$MODE" == "help" ]]; then
  usage
  exit 0
fi

if [[ "$MODE" == "status" ]]; then
  if [ ! -f "$PRD_FILE" ]; then
    echo "no prd.json at $PRD_FILE" >&2
    exit 1
  fi
  command -v jq >/dev/null 2>&1 || { echo "ralph.sh --status needs jq" >&2; exit 1; }
  jq -r '
    "\(.project // "project")  branch=\(.branchName // "-")",
    "total=\(.userStories | length) passing=\([.userStories[] | select(.passes)] | length) pending=\([.userStories[] | select(.passes != true)] | length)",
    (.userStories | sort_by(.priority) | .[] | select(.passes != true)
      | "  [ ] \(.id) p\(.priority) \(.title)"),
    (if ([.userStories[] | select(.passes != true)] | length) == 0
     then "ALL STORIES PASSING" else "NOT COMPLETE" end)' "$PRD_FILE"
  exit 0
fi

# --- engine selection, validated BEFORE any iteration runs
if [ -z "$TOOL" ]; then
  if [ -f "$SCRIPT_DIR/ralph-local.py" ]; then
    TOOL="local"
  elif [ -x "${RALPH_ASWARM_PY:-$HOME/.local/share/uv/tools/autoswarm/bin/python}" ] \
       && [ -f "${RALPH_ASWARM_LAUNCH:-$HOME/.agents/skills/autoswarm/scripts/launch.py}" ]; then
    TOOL="freebuff"
  elif command -v claude >/dev/null 2>&1; then
    TOOL="claude"
  elif command -v amp >/dev/null 2>&1; then
    TOOL="amp"
  else
    echo "Error: no ralph engine found (local ralph-local.py, freebuff/AutoSwarm, claude, amp)." >&2
    echo "       Run with --tool <name>, or install one." >&2
    exit 1
  fi
  echo "ralph.sh: no --tool given, using engine '$TOOL' (override with --tool or RALPH_TOOL)" >&2
fi

if [[ "$TOOL" != "amp" && "$TOOL" != "claude" && "$TOOL" != "freebuff" && "$TOOL" != "local" ]]; then
  echo "Error: Invalid tool '$TOOL'. Must be local, freebuff, claude or amp."
  exit 1
fi

# A missing binary used to fail inside every iteration ("/dev/stderr: Permission
# denied"), so a whole run could burn its budget doing nothing. Fail now instead.
case "$TOOL" in
  local)
    [ -f "$SCRIPT_DIR/ralph-local.py" ] || { echo "Error: --tool local needs $SCRIPT_DIR/ralph-local.py" >&2; exit 1; }
    command -v python3 >/dev/null 2>&1 || { echo "Error: --tool local needs python3" >&2; exit 1; }
    ;;
  claude)
    command -v claude >/dev/null 2>&1 || { echo "Error: --tool claude requested but claude is not installed" >&2; exit 1; }
    ;;
  amp)
    command -v amp >/dev/null 2>&1 || { echo "Error: --tool amp requested but amp is not installed" >&2; exit 1; }
    ;;
esac

command -v jq >/dev/null 2>&1 || { echo "Error: ralph.sh needs jq to read $PRD_FILE" >&2; exit 1; }
if [ ! -f "$PRD_FILE" ]; then
  echo "Error: no prd.json at $PRD_FILE (make one with the ralph skill, or run the ralph launcher)" >&2
  exit 1
fi

# Stream tool output when /dev/stderr is writable; as root under some ssh
# invocations it is not, and `tee /dev/stderr` then aborts the iteration.
stream_tool() {
  if [ -w /dev/stderr ]; then
    tee /dev/stderr
  else
    cat
  fi
}

# Archive previous run if branch changed
if [ -f "$PRD_FILE" ] && [ -f "$LAST_BRANCH_FILE" ]; then
  CURRENT_BRANCH=$(jq -r '.branchName // empty' "$PRD_FILE" 2>/dev/null || echo "")
  LAST_BRANCH=$(cat "$LAST_BRANCH_FILE" 2>/dev/null || echo "")
  
  if [ -n "$CURRENT_BRANCH" ] && [ -n "$LAST_BRANCH" ] && [ "$CURRENT_BRANCH" != "$LAST_BRANCH" ]; then
    # Archive the previous run
    DATE=$(date +%Y-%m-%d)
    # Strip "ralph/" prefix from branch name for folder
    FOLDER_NAME=$(echo "$LAST_BRANCH" | sed 's|^ralph/||')
    ARCHIVE_FOLDER="$ARCHIVE_DIR/$DATE-$FOLDER_NAME"
    
    echo "Archiving previous run: $LAST_BRANCH"
    mkdir -p "$ARCHIVE_FOLDER"
    [ -f "$PRD_FILE" ] && cp "$PRD_FILE" "$ARCHIVE_FOLDER/"
    [ -f "$PROGRESS_FILE" ] && cp "$PROGRESS_FILE" "$ARCHIVE_FOLDER/"
    echo "   Archived to: $ARCHIVE_FOLDER"
    
    # Reset progress file for new run
    echo "# Ralph Progress Log" > "$PROGRESS_FILE"
    echo "Started: $(date)" >> "$PROGRESS_FILE"
    echo "---" >> "$PROGRESS_FILE"
  fi
fi

# Track current branch
if [ -f "$PRD_FILE" ]; then
  CURRENT_BRANCH=$(jq -r '.branchName // empty' "$PRD_FILE" 2>/dev/null || echo "")
  if [ -n "$CURRENT_BRANCH" ]; then
    echo "$CURRENT_BRANCH" > "$LAST_BRANCH_FILE"
  fi
fi

# Initialize progress file if it doesn't exist
if [ ! -f "$PROGRESS_FILE" ]; then
  echo "# Ralph Progress Log" > "$PROGRESS_FILE"
  echo "Started: $(date)" >> "$PROGRESS_FILE"
  echo "---" >> "$PROGRESS_FILE"
fi

# Freebuff engine: the Freebuff CLI has no headless mode, so we drive it through
# the freebuff ACP adapter that AutoSwarm registers as provider "freebuff".
fb_run() {
  local py launch home agent
  py="${RALPH_ASWARM_PY:-$HOME/.local/share/uv/tools/autoswarm/bin/python}"
  launch="${RALPH_ASWARM_LAUNCH:-$HOME/.agents/skills/autoswarm/scripts/launch.py}"
  home="${RALPH_ASWARM_HOME:-$HOME/Library/Application Support/autoswarm}"
  if [ ! -x "$py" ] || [ ! -f "$launch" ]; then
    echo "Error: Freebuff engine needs AutoSwarm ($py / $launch)." >&2
    echo "       Run with --tool claude or --tool amp instead." >&2
    return 1
  fi
  # No RALPH_FREEBUFF_AGENT => omit --agent so AutoSwarm's configured
  # default_agent decides; set it to pin a specific provider explicitly.
  if [ -n "${RALPH_FREEBUFF_AGENT:-}" ]; then
    FREEBUFF_ACP_TURN_TIMEOUT="${RALPH_FREEBUFF_TURN_TIMEOUT:-600}" \
      "$py" "$launch" --home "$home" run --agent "$RALPH_FREEBUFF_AGENT" --input "$1" --cwd "$2"
  else
    FREEBUFF_ACP_TURN_TIMEOUT="${RALPH_FREEBUFF_TURN_TIMEOUT:-600}" \
      "$py" "$launch" --home "$home" run --input "$1" --cwd "$2"
  fi
}

if [[ "$TOOL" == "local" ]]; then
  if [ ! -f "$SCRIPT_DIR/ralph-local.py" ]; then
    echo "Error: --tool local needs scripts/ralph/ralph-local.py."
    exit 1
  fi
fi

if [[ "$TOOL" == "freebuff" ]]; then
  if [ ! -x "${RALPH_ASWARM_PY:-$HOME/.local/share/uv/tools/autoswarm/bin/python}" ]; then
    echo "Error: --tool freebuff needs the AutoSwarm launcher (see ~/.agents/skills/autoswarm)."
    exit 1
  fi
fi

echo "Starting Ralph - Tool: $TOOL - Max iterations: $MAX_ITERATIONS"

for i in $(seq 1 $MAX_ITERATIONS); do
  echo ""
  echo "==============================================================="
  echo "  Ralph Iteration $i of $MAX_ITERATIONS ($TOOL)"
  echo "==============================================================="

  # Run the selected tool with the ralph prompt
  if [[ "$TOOL" == "amp" ]]; then
    OUTPUT=$(cat "$SCRIPT_DIR/prompt.md" | amp --dangerously-allow-all 2>&1 | stream_tool) || true
  elif [[ "$TOOL" == "local" ]]; then
    LOCAL_TMP="${RALPH_LOCAL_TMP:-${TMPDIR:-/tmp}/ralph-local}"
    mkdir -p "$LOCAL_TMP"
    LOCAL_INPUT="$LOCAL_TMP/input.md"
    STORY=$(jq -r '([.userStories[] | select(.passes != true)] | sort_by(.priority) | .[0] // {}) | "\(.id // "none") \(.title // "no pending story")"' \
      "$SCRIPT_DIR/prd.json" 2>/dev/null || echo "none")
    cat "$SCRIPT_DIR/CLAUDE.md" > "$LOCAL_INPUT"
    printf "Repo root (your cwd): %s\nPRD file: %s\nProgress log: %s\nUse these exact absolute paths - prd.json and progress.txt are NOT in the repo root.\n" \
      "$PWD" "$PRD_FILE" "$PROGRESS_FILE" >> "$LOCAL_INPUT"
    printf "Reminder: prd.json = %s ; progress.txt = %s.\n" "$PRD_FILE" "$PROGRESS_FILE" >> "$LOCAL_INPUT"
    printf 'Iteration %s of %s started %s. Next pending story: %s.\n' \
      "$i" "$MAX_ITERATIONS" "$(date '+%Y-%m-%d %H:%M:%S')" "$STORY" >> "$LOCAL_INPUT"
    OUTPUT=$(python3 "$SCRIPT_DIR/ralph-local.py" "$LOCAL_INPUT" "$PWD" 2>>"$LOCAL_TMP/stderr.log") || true
    printf '%s\n' "$OUTPUT"
    if [ "$(jq '[.userStories[] | select(.passes != true)] | length' "$SCRIPT_DIR/prd.json" 2>/dev/null)" = "0" ]; then
      OUTPUT="$OUTPUT
<promise>COMPLETE</promise>"
    fi
  elif [[ "$TOOL" == "freebuff" ]]; then
    # Freebuff does not auto-load repo instruction files, so name them explicitly.
    # The full instructions go in a repo file: a multi-KB bracketed paste is turned
    # into attachment cards by the TUI instead of composer text, so the typed
    # prompt only points at that file.
    FB_TMP="${RALPH_FB_TMP:-${TMPDIR:-/tmp}/ralph-freebuff}"
    mkdir -p "$FB_TMP"
    FB_PROMPT="$SCRIPT_DIR/.freebuff-task.md"
    {
      printf 'You are one iteration of an autonomous loop in this repository: %s\n' "$PWD"
      printf 'Project conventions live in AGENTS.md / CLAUDE.md at the repo root; read them first if present.\n'
      printf 'Use your file and shell tools. Do exactly one story, then stop.\n\n'
      cat "$SCRIPT_DIR/CLAUDE.md"
    } > "$FB_PROMPT"
    # Keep that file out of commits without touching the project's .gitignore.
    if git rev-parse --git-dir >/dev/null 2>&1; then
      EXCLUDE="$(git rev-parse --git-path info/exclude)"
      mkdir -p "$(dirname "$EXCLUDE")"
      grep -qxF 'scripts/ralph/.freebuff-task.md' "$EXCLUDE" 2>/dev/null || \
        echo 'scripts/ralph/.freebuff-task.md' >> "$EXCLUDE"
    fi
    # stdout is the JSON receipt; stderr is progress noise and must not corrupt it.
    FB_INPUT="$FB_TMP/input.md"
    # Freebuff refuses a message that repeats one it has already received ("Scripted
    # or automated use"), which silently kills every iteration after the first: the
    # pointer text used to be byte-identical each time. Naming the iteration, the
    # pending story and the start time keeps each turn a genuinely different message
    # and hands the agent the context it needs.
    STORY=$(jq -r '([.userStories[] | select(.passes != true)] | sort_by(.priority) | .[0] // {}) | "\(.id // "none") \(.title // "no pending story")"' \
      "$SCRIPT_DIR/prd.json" 2>/dev/null || echo "none")
    printf 'Iteration %s of %s started %s. Next pending story: %s.\nRead the file scripts/ralph/.freebuff-task.md in this repository and follow it exactly.\n' \
      "$i" "$MAX_ITERATIONS" "$(date '+%Y-%m-%d %H:%M:%S')" "$STORY" > "$FB_INPUT"
    FB_JSON=$(fb_run "$FB_INPUT" "$PWD" 2>>"$FB_TMP/stderr.log") || true
    OUTPUT=$(printf '%s' "$FB_JSON" | jq -r '.data.content // .data.error // empty' 2>/dev/null)
    if [ -z "$OUTPUT" ]; then
      echo "freebuff iteration produced no parseable content; raw receipt:" >&2
      printf '%s\n' "$FB_JSON" | head -20 >&2
      echo "stderr log: $FB_TMP/stderr.log" >&2
    else
      printf '%s\n' "$OUTPUT"
    fi
    # prd.json is authoritative: once every story passes the loop is done, even if
    # the agent's closing reply omitted the promise marker.
    if [ "$(jq '[.userStories[] | select(.passes != true)] | length' "$SCRIPT_DIR/prd.json" 2>/dev/null)" = "0" ]; then
      OUTPUT="$OUTPUT
<promise>COMPLETE</promise>"
    fi
  else
    # Claude Code: use --dangerously-skip-permissions for autonomous operation, --print for output
    OUTPUT=$(claude --dangerously-skip-permissions --print < "$SCRIPT_DIR/CLAUDE.md" 2>&1 | stream_tool) || true
  fi
  
  # Completion is prd.json-authoritative: a non-complete reply can still quote the
  # marker in prose ("… end normally without `<promise>COMPLETE</promise>`"), so the
  # marker alone must not stop the loop.
  PENDING=$(jq '[.userStories[] | select(.passes != true)] | length' "$SCRIPT_DIR/prd.json" 2>/dev/null || echo "unknown")
  if [ "$PENDING" = "0" ]; then
    echo ""
    echo "Ralph completed all tasks!"
    echo "Completed at iteration $i of $MAX_ITERATIONS"
    exit 0
  fi
  
  echo "Iteration $i complete. Continuing..."
  sleep 2
done

echo ""
echo "Ralph reached max iterations ($MAX_ITERATIONS) without completing all tasks."
echo "Check $PROGRESS_FILE for status."
exit 1
