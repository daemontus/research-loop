#!/usr/bin/env bash
# Ticket 01 macOS check: run this INSIDE a macOS podman machine, not on the
# macOS host itself.  It repeats the core Ticket 01 mechanisms with the
# kernel-overlayfs-inside-the-Container mechanism, because a macOS podman
# machine may not have /dev/fuse, fuse-overlayfs or fusermount3.
#
# Exact invocation (from the repository on macOS):
#
#   podman machine ssh
#     # inside the VM shell:
#     cat > /tmp/check-macos-overlay.sh
#     ... paste this file, then Ctrl-D ...
#     chmod +x /tmp/check-macos-overlay.sh
#     /tmp/check-macos-overlay.sh
#
# or, if your podman machine ssh accepts a remote command:
#
#   podman machine ssh 'cat > /tmp/check-macos-overlay.sh && chmod +x /tmp/check-macos-overlay.sh' \
#     < scripts/v2/check-macos-overlay.sh
#   podman machine ssh /tmp/check-macos-overlay.sh
#
# It prints environment facts, runs stack mount, persistent upper, Checkpoint
# freeze, discarded Review view, whiteout/opaque detection and flatten, then
# removes every Container, image and temporary directory it created.  It exits
# non-zero if any check fails.

set -euo pipefail
umask 022

IMAGE="${PAT_A_MAT_CHECK_IMAGE:-docker.io/library/alpine:3.20}"
LABEL="pat-a-mat.macos-check=1"
PODMAN="${PODMAN:-podman}"
RUN_ID="macos-check-$$"

TMP=""
ENTRY=""
FAILURES=0
HAD_IMAGE=0
CLEANED=0

p() { "$PODMAN" "$@"; }

say() { printf '\n=== %s ===\n' "$*"; }
pass() { printf 'PASS: %s\n' "$*"; }
failcheck() {
  FAILURES=$((FAILURES + 1))
  printf 'FAIL: %s\n' "$*" >&2
}

cleanup() {
  if [ "$CLEANED" = 1 ]; then
    return 0
  fi
  CLEANED=1
  set +e
  if command -v "$PODMAN" >/dev/null 2>&1; then
    while read -r id; do
      [ -n "$id" ] || continue
      p kill "$id" >/dev/null 2>&1
      p rm -f -t 0 "$id" >/dev/null 2>&1 || p rm -f "$id" >/dev/null 2>&1
    done < <(p ps -aq --filter "label=$LABEL" 2>/dev/null)
    if [ "$HAD_IMAGE" = 0 ]; then
      p rmi -f "$IMAGE" >/dev/null 2>&1
    fi
  fi
  if [ -n "$TMP" ] && [ -e "$TMP" ]; then
    chmod -R u+rwX "$TMP" >/dev/null 2>&1
    rm -rf "$TMP" >/dev/null 2>&1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

wait_running() {
  local name="$1" i
  for i in $(seq 1 60); do
    if p exec "$name" true >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  p logs "$name" 2>&1 || true
  return 1
}

rm_ctr() {
  local name="$1"
  p kill "$name" >/dev/null 2>&1 || true
  if ! p rm -f -t 0 "$name" >/dev/null 2>&1; then
    p rm -f "$name" >/dev/null 2>&1 || true
  fi
}

rm_state() {
  chmod -R u+rwX "$1" >/dev/null 2>&1 || true
  rm -rf "$1" >/dev/null 2>&1 || true
}

# start_ctr NAME STATE LOWERDIR [extra podman run args...]
start_ctr() {
  local name="$1" state="$2" lower="$3"
  shift 3
  mkdir -p "$state/upper" "$state/work"
  p run -d --name "$name" --cap-add SYS_ADMIN --label "$LABEL" \
    -v "$TMP/layers:/layers:ro" \
    -v "$TMP/checkpoints:/checkpoints:ro" \
    -v "$state:/state:rw" \
    -v "$ENTRY:/entry.sh:ro" \
    -e "LOWERDIR=$lower" \
    "$@" \
    --entrypoint /entry.sh "$IMAGE" sleep infinity >/dev/null
  wait_running "$name"
}

check_environment() {
  say "Environment inside the podman machine"
  echo "uname: $(uname -a)"
  echo "os-release: $(. /etc/os-release 2>/dev/null && echo "${NAME:-unknown} ${VERSION_ID:-unknown}")"
  echo "user: $(id)"
  echo "podman: $("$PODMAN" --version 2>/dev/null || echo missing)"
  echo "/dev/fuse: $(ls -l /dev/fuse 2>&1 || true)"
  if command -v fuse-overlayfs >/dev/null 2>&1; then
    echo "fuse-overlayfs: $(fuse-overlayfs --version 2>&1 | tr '\n' ' ')"
    echo "fusermount3: $(command -v fusermount3 2>/dev/null || echo missing)"
  else
    echo "fuse-overlayfs: missing"
  fi
  if command -v getfattr >/dev/null 2>&1; then
    echo "getfattr: available"
  else
    echo "getfattr: missing (opaque xattr checked through the mounted view only)"
  fi

  local info=""
  info="$(p info --format 'rootless={{.Host.Security.Rootless}} cgroup={{.Host.CgroupManager}} graphDriver={{.Store.GraphDriverName}} graphRoot={{.Store.GraphRoot}} runRoot={{.Store.RunRoot}} kernel={{.Host.Kernel}}' 2>/dev/null || true)"
  if [ -n "$info" ]; then
    echo "podman info: $info"
    local graph_root
    graph_root="$(printf '%s' "$info" | sed -n 's/.*graphRoot=\([^ ]*\).*/\1/p')"
    if [ -n "$graph_root" ]; then
      echo "graphRoot filesystem: $(stat -f -c %T "$graph_root" 2>/dev/null || echo unknown)"
    fi
  else
    echo "podman info:"
    p info 2>&1 | sed -n '1,40p'
  fi

  echo "temporary root: $TMP"
  echo "temporary root filesystem: $(stat -f -c %T "$TMP" 2>/dev/null || echo unknown)"
  df -h "$TMP" 2>/dev/null || true
  case "$(stat -f -c %T "$TMP" 2>/dev/null || true)" in
    virtiofs|9p|nfs*|fuseblk|fuse*)
      failcheck "temporary root is on a host-shared filesystem ($(stat -f -c %T "$TMP" 2>/dev/null)); ADR-0003 requires Sandbox data on the Podman VM disk"
      ;;
    *)
      pass "temporary root is on the Podman VM disk filesystem"
      ;;
  esac

  if ! p run --rm --label "$LABEL" "$IMAGE" sh -c 'echo podman-ok; id' 2>&1; then
    failcheck "rootless Podman cannot start a Container in the podman machine"
  else
    pass "Podman starts a Container in the podman machine"
  fi
}

prepare() {
  say "Prepare Layers and the kernel-overlayfs entrypoint"

  mkdir -p "$TMP/layers/L0/op" "$TMP/layers/L1" "$TMP/checkpoints"
  ENTRY="$TMP/entry.sh"

  printf 'base\n' >"$TMP/layers/L0/base.txt"
  printf 'base shared\n' >"$TMP/layers/L0/shared.txt"
  printf 'x\n' >"$TMP/layers/L0/op/x.txt"
  printf 'y\n' >"$TMP/layers/L0/op/y.txt"
  printf 'from L1\n' >"$TMP/layers/L1/layer1.txt"
  printf 'layer1 shared\n' >"$TMP/layers/L1/shared.txt"
  chmod 644 "$TMP"/layers/L0/*.txt "$TMP"/layers/L0/op/*.txt "$TMP"/layers/L1/*.txt

  cat >"$ENTRY" <<'EOS'
#!/bin/sh
set -e
mkdir -p /sandbox
opts="lowerdir=${LOWERDIR},upperdir=/state/upper,workdir=/state/work"
if ! mount -t overlay overlay -o "userxattr,$opts" /sandbox 2>/dev/null; then
  mount -t overlay overlay -o "$opts" /sandbox
fi
exec "$@"
EOS
  chmod 755 "$ENTRY"

  echo "Layers (bottom to top): L0 ($(find "$TMP/layers/L0" -type f | wc -l) files), L1 ($(find "$TMP/layers/L1" -type f | wc -l) files)"
  pass "test fixtures prepared in $TMP"
}

check_stack_and_upper() {
  say "Stack mount, persistent upper, whiteout and opaque directory"

  local name="$RUN_ID-stack"
  if ! start_ctr "$name" "$TMP/state" "/layers/L1:/layers/L0"; then
    failcheck "Container could not mount the kernel overlayfs stack of read-only Layers inside the Container"
    echo "Container logs:"
    p logs "$name" 2>&1 || true
    rm_ctr "$name"
    return 1
  fi

  local out rc=0
  set +e
  out="$(p exec "$name" sh -c '
    set -e
    echo "seen: base=$(cat /sandbox/base.txt) shared=$(cat /sandbox/shared.txt) layer1=$(cat /sandbox/layer1.txt)"
    echo persisted > /sandbox/persist.txt
    rm /sandbox/base.txt
    rm -rf /sandbox/op
    mkdir /sandbox/op
    echo z > /sandbox/op/z.txt
    [ ! -e /sandbox/op/x.txt ] || { echo "opaque leak"; exit 1; }
    echo "combined: op=$(ls /sandbox/op | tr "\n" " ")"
  ' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then
    failcheck "writes or reads inside the stacked Overlay failed (rc=$rc)"
  else
    if printf '%s' "$out" | grep -Fq "seen: base=base shared=layer1 shared layer1=from L1"; then
      pass "stack of read-only Layers is visible from inside the Container with top Layer winning"
    else
      failcheck "stack mount did not show the expected files"
    fi
    if printf '%s' "$out" | grep -Fq "combined: op=z.txt"; then
      pass "opaque directory hides lower op/x.txt and op/y.txt"
    else
      failcheck "opaque directory did not hide lower files"
    fi
  fi

  say "Host upper directory inspection (whiteout node and opaque xattr)"
  local upper="$TMP/state/upper"
  find "$upper" -printf '%y %m %p\n' | sort
  if [ -e "$upper/base.txt" ] && [ -c "$upper/base.txt" ]; then
    echo "whiteout node: $(ls -l "$upper/base.txt" 2>&1)"
    echo "device numbers: $(stat -c '%t:%T' "$upper/base.txt" 2>&1) (expected 0:0)"
    if [ "$(stat -c '%t:%T' "$upper/base.txt" 2>/dev/null || true)" = "0:0" ]; then
      pass "deletion is a character device 0/0 whiteout in the upper directory"
    else
      failcheck "deletion node is not character device 0/0"
    fi
  else
    failcheck "deleting a lower file did not leave a whiteout node in the upper directory"
  fi
  if command -v getfattr >/dev/null 2>&1; then
    local opaque
    opaque="$(getfattr -n user.overlay.opaque --only-values "$upper/op" 2>/dev/null || true)"
    echo "opaque xattr user.overlay.opaque=$opaque"
    if [ "$opaque" = "y" ]; then
      pass "opaque directory is marked with user.overlay.opaque=y"
    else
      failcheck "opaque directory lacks user.overlay.opaque=y"
    fi
  else
    echo "getfattr missing; opaque marker verified through the mounted view only"
  fi

  # Re-attach the same upper directory to a fresh Container after removal.
  rm_ctr "$name"
  local name2="$RUN_ID-stack2"
  if start_ctr "$name2" "$TMP/state" "/layers/L1:/layers/L0"; then
    local out2
    out2="$(p exec "$name2" sh -c '[ ! -e /sandbox/base.txt ] || { echo "whiteout lost"; exit 1; }; cat /sandbox/persist.txt; cat /sandbox/shared.txt' 2>&1 || true)"
    printf 're-attached Container reads persist=%s\n' "$(printf '%s' "$out2" | tr '\n' ' ')"
    if printf '%s' "$out2" | grep -Fq "persisted" && printf '%s' "$out2" | grep -Fq "layer1 shared" && ! printf '%s' "$out2" | grep -Fq "whiteout lost"; then
      pass "Overlay persists across Container removal and re-attaches to a fresh Container"
    else
      failcheck "re-attached Container did not see the persistent upper directory"
    fi
  else
    failcheck "fresh Container could not re-attach the persistent upper directory"
  fi
  rm_ctr "$name2"
}

check_checkpoint() {
  say "Freeze the upper directory into a Checkpoint Layer"
  local ckpt="$TMP/checkpoints/c1"
  rm -rf "$ckpt"
  local copied=0
  if cp -a "$TMP/state/upper" "$ckpt" 2>"$TMP/cp.err"; then
    copied=1
  else
    printf 'cp -a output: '; cat "$TMP/cp.err"
  fi
  if [ "$copied" = 1 ]; then
    find "$ckpt" -printf '%y %m %p\n' | sort
    if [ -c "$ckpt/base.txt" ] && [ -f "$ckpt/persist.txt" ]; then
      pass "Checkpoint Layer freezes the upper directory, including whiteout nodes (cp -a worked as the podman machine user)"
    else
      failcheck "Checkpoint Layer is missing the whiteout node or the persistent file"
    fi
  else
    failcheck "cp -a could not freeze whiteout nodes into a Checkpoint Layer (unprivileged mknod 0/0 refused on this VM)"
  fi
}

check_review() {
  say "Fresh Review view on the Checkpoint; writes discarded"

  local lower="/checkpoints/c1:/layers/L1:/layers/L0"
  local name="$RUN_ID-review"
  if ! start_ctr "$name" "$TMP/review-state" "$lower"; then
    failcheck "Review view Container could not mount the Checkpoint"
    echo "Container logs:"
    p logs "$name" 2>&1 || true
    rm_ctr "$name"
    return 1
  fi

  local out rc=0
  set +e
  out="$(p exec "$name" sh -c '
    set -e
    echo "review sees: shared=$(cat /sandbox/shared.txt) persist=$(cat /sandbox/persist.txt)"
    [ ! -e /sandbox/base.txt ] || { echo "base leaked"; exit 1; }
    [ ! -e /sandbox/op/x.txt ] || { echo "opaque leaked"; exit 1; }
    echo "review scratch" > /sandbox/review-only.txt
    echo "review tampered" > /sandbox/shared.txt
    echo "review now sees: $(cat /sandbox/shared.txt) / $(cat /sandbox/review-only.txt)"
  ' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then
    failcheck "Review view reads/writes failed (rc=$rc)"
  else
    if printf '%s' "$out" | grep -Fq "review sees: shared=layer1 shared persist=persisted"; then
      pass "Review view starts on the frozen Checkpoint"
    else
      failcheck "Review view did not show the Checkpoint content"
    fi
    if printf '%s' "$out" | grep -Fq "review now sees: review tampered / review scratch"; then
      pass "Review view writes are visible inside that view"
    else
      failcheck "Review view write was not visible inside the view"
    fi
  fi
  rm_ctr "$name"
  rm_state "$TMP/review-state"

  if [ -e "$TMP/checkpoints/c1/review-only.txt" ]; then
    failcheck "Review scratch file leaked into the Checkpoint"
  fi
  if [ -f "$TMP/checkpoints/c1/shared.txt" ] && grep -Fq "review tampered" "$TMP/checkpoints/c1/shared.txt"; then
    failcheck "Review write mutated the Checkpoint"
  fi

  local name2="$RUN_ID-review2"
  if start_ctr "$name2" "$TMP/review-state2" "$lower"; then
    local out2 rc2=0
    set +e
    out2="$(p exec "$name2" sh -c '
      echo "fresh review: shared=$(cat /sandbox/shared.txt)"
      if [ -e /sandbox/review-only.txt ]; then echo "scratch persisted"; exit 1; else echo "scratch absent"; fi
    ' 2>&1)"
    rc2=$?
    set -e
    printf '%s\n' "$out2"
    if [ "$rc2" -eq 0 ] && printf '%s' "$out2" | grep -Fq "fresh review: shared=layer1 shared" && printf '%s' "$out2" | grep -Fq "scratch absent"; then
      pass "fresh Review view discards the previous view's writes and leaves the Checkpoint unchanged"
    else
      failcheck "fresh Review view saw discarded writes or mutated Checkpoint"
    fi
  else
    failcheck "fresh Review view Container could not start"
  fi
  rm_ctr "$name2"
}

check_flatten() {
  say "Flatten the integrated stack into a single Layer"
  local lower="/checkpoints/c1:/layers/L1:/layers/L0"
  local flat="$TMP/flat"
  rm -rf "$flat"
  mkdir -p "$flat"

  local name="$RUN_ID-flatten"
  if ! start_ctr "$name" "$TMP/flat-state" "$lower" -v "$flat:/out:rw"; then
    failcheck "flatten Container could not start"
    echo "Container logs:"
    p logs "$name" 2>&1 || true
    rm_ctr "$name"
    return 1
  fi

  local out rc=0
  set +e
  out="$(p exec "$name" sh -c 'set -e; cp -a /sandbox/. /out/; echo flattened' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$out"
  rm_ctr "$name"
  rm_state "$TMP/flat-state"

  if [ "$rc" -ne 0 ] || [ ! -f "$flat/shared.txt" ]; then
    failcheck "flatten copy from the combined view failed (rc=$rc)"
    return 1
  fi

  find "$flat" -printf '%y %m %p\n' | sort
  if [ -n "$(find "$flat" -type c -print -quit)" ]; then
    failcheck "flattened Layer still contains a whiteout node"
  else
    pass "flattened Layer has no whiteout nodes"
  fi
  if find "$flat" -name '.wh.*' -print -quit | grep -q .; then
    failcheck "flattened Layer still contains .wh.* markers"
  else
    pass "flattened Layer has no whiteout marker names"
  fi
  if [ -e "$flat/base.txt" ] || [ -e "$flat/op/x.txt" ]; then
    failcheck "flattened Layer exposes a deleted or hidden lower file"
  else
    pass "flattened Layer hides deleted base.txt and opaque-directory lower files"
  fi
  if [ "$(cat "$flat/shared.txt" 2>/dev/null || true)" = "layer1 shared" ] && [ "$(cat "$flat/persist.txt" 2>/dev/null || true)" = "persisted" ] && [ "$(cat "$flat/op/z.txt" 2>/dev/null || true)" = "z" ]; then
    pass "flattened Layer content matches the combined view"
  else
    failcheck "flattened Layer content differs from the combined view"
  fi

  # The flattened Layer alone must serve as the new Sandbox stack.
  local fstate="$TMP/flat-check-state"
  mkdir -p "$fstate/upper" "$fstate/work"
  local fname="$RUN_ID-flat-check"
  p run -d --name "$fname" --cap-add SYS_ADMIN --label "$LABEL" \
    -v "$flat:/flattened:ro" \
    -v "$fstate:/state:rw" \
    -v "$ENTRY:/entry.sh:ro" \
    -e "LOWERDIR=/flattened" \
    --entrypoint /entry.sh "$IMAGE" sleep infinity >/dev/null
  if wait_running "$fname"; then
    local fout
    fout="$(p exec "$fname" sh -c 'set -e; echo "flat shared=$(cat /sandbox/shared.txt) persist=$(cat /sandbox/persist.txt) opz=$(cat /sandbox/op/z.txt)"; [ ! -e /sandbox/base.txt ] || exit 1' 2>&1 || true)"
    printf '%s\n' "$fout"
    if printf '%s' "$fout" | grep -Fq "flat shared=layer1 shared persist=persisted opz=z"; then
      pass "flattened Layer works as the only Layer in a fresh Container"
    else
      failcheck "flattened Layer did not work as a single-Layer stack"
    fi
  else
    failcheck "Container could not mount the flattened Layer"
    p logs "$fname" 2>&1 || true
  fi
  rm_ctr "$fname"
  rm_state "$fstate"
}

main() {
  TMP="$(mktemp -d "${TMPDIR:-$HOME}/pat-a-mat-macos-check.XXXXXX")"

  if p image exists "$IMAGE" >/dev/null 2>&1; then
    HAD_IMAGE=1
  else
    HAD_IMAGE=0
    if ! p pull "$IMAGE" >/dev/null 2>&1; then
      printf 'could not pull %s inside the podman machine (network needed)\n' "$IMAGE" >&2
      failcheck "could not pull the check image"
    fi
  fi

  check_environment
  if prepare; then
    check_stack_and_upper || true
    check_checkpoint || true
    check_review || true
    check_flatten || true
  fi

  say "Summary"
  if [ "$FAILURES" -eq 0 ]; then
    echo "ALL MACOS PODMAN MACHINE CHECKS PASSED"
  else
    echo "$FAILURES CHECK(S) FAILED"
  fi
  cleanup
  echo "temporary directory removed: $(if [ -e "$TMP" ]; then echo no; else echo yes; fi)"
  [ "$FAILURES" -eq 0 ]
}

main "$@"
