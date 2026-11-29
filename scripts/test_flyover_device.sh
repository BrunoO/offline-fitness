#!/usr/bin/env bash
# On-device smoke check for the Android 3D Flyover.
#
# Clears adb logcat, guides the tester through 3 consecutive flyover sessions
# on the connected Android device, and fails if logcat records any fatal Java
# exception, ExpoModulesCore view-creation error, native Maps3DDynamite crash
# (SIGABRT/SIGTRAP/SIGSEGV), or GoogleMap3DContainer error.
#
# Usage:
#   scripts/test_flyover_device.sh
#   scripts/test_flyover_device.sh --check-only   # inspect existing logcat without clearing/prompting

set -euo pipefail

CHECK_ONLY=0
if [ "${1:-}" = "--check-only" ]; then
  CHECK_ONLY=1
fi

if ! command -v adb >/dev/null 2>&1; then
  echo "ERROR: adb not found in PATH." >&2
  exit 2
fi

DEVICE_COUNT="$(adb devices | awk 'NR>1 && $2=="device" {count++} END {print count+0}')"
if [ "${DEVICE_COUNT}" -eq 0 ]; then
  echo "ERROR: No connected Android device found via 'adb devices'." >&2
  exit 2
fi

if [ "${CHECK_ONLY}" -eq 0 ]; then
  adb logcat -c
  cat <<'EOF'
=== 3D Flyover On-Device Smoke Checklist ===
Logcat has been cleared. On the connected phone, perform:
  1. Open an activity with GPS -> tap 3D Flyover -> let the Earth dive begin -> close it.
  2. Select a DIFFERENT activity -> tap 3D Flyover -> press Play for ~5s -> close it.
  3. Open a 3rd 3D Flyover -> verify map renders (not blank) -> close it.

Press [Enter] once done to inspect logcat for crashes or errors...
EOF
  read -r _
fi

LOG_FILE="$(mktemp)"
trap 'rm -f "${LOG_FILE}"' EXIT
adb logcat -d > "${LOG_FILE}"

FAILURES=0

check_pattern() {
  local label="$1"
  local pattern="$2"
  local matches
  matches="$(grep -nE "${pattern}" "${LOG_FILE}" || true)"
  if [ -n "${matches}" ]; then
    echo "FAIL: ${label}"
    echo "${matches}" | head -n 20
    echo ""
    FAILURES=$((FAILURES + 1))
  fi
}

check_pattern \
  "Fatal Android exception (FATAL EXCEPTION / IllegalStateException in Maps3D)" \
  "FATAL EXCEPTION|com\.google\.android\.gms\.maps3d\.zzbb\.onCreate|The specified child already has a parent"

check_pattern \
  "ExpoModulesCore failed to create GoogleMap3DContainer" \
  "ExpoModulesCore: Couldn't create view of type class com\.offlinefitness\.maps3d\.GoogleMap3DContainer"

check_pattern \
  "Native signal crash in Maps3DDynamite / Skia (SIGABRT / SIGTRAP / SIGSEGV)" \
  "Fatal signal (6|5|11) \((SIGABRT|SIGTRAP|SIGSEGV)\).*offlinefitness|Maps3DDynamite.*bad_optional_access|SkiaCanvas::drawGlyphs"

check_pattern \
  "GoogleMap3DContainer error or detach warning" \
  "GoogleMap3DContainer:.*(Failed to|detachFromParent: view still has parent)"

if [ "${FAILURES}" -gt 0 ]; then
  echo "❌ 3D Flyover device smoke check FAILED (${FAILURES} category match(es))."
  exit 1
fi

echo "✅ 3D Flyover device smoke check PASSED (0 crashes, 0 view-creation errors)."
exit 0
