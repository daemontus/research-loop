#!/usr/bin/env bash
# Throwaway ticket 01 prototype: Overlay stacking, Checkpoints, Review views,
# Integration and flattening under rootless Podman.
#
# One command re-runs every step from a clean temporary directory:
#   bash scripts/v2/prototype-overlay.sh
#
# It creates its Podman storage, layers and temporary directories under one
# mktemp directory inside the repository (or $PAT_A_MAT_HOME when set) and
# removes all of them again.  It only needs rootless Podman, fuse-overlayfs,
# fusermount3 and Python 3 on a Linux host.  It never touches the network
# except pulling the small alpine image into the temporary Podman storage.

set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
HELPER="$SCRIPT_DIR/prototype_overlay.py"

IMAGE="docker.io/library/alpine:3.20"
LABEL="pat-a-mat.prototype-01=1"
RUN_ID="proto01-$$"

WORK=""
RUNTIME_DIR=""
CLEANED=0
CLEANUP_OK=0
declare -a MOUNTS=()
declare -a STACK=()
declare -a BASE_STACK=()

say() { printf '\n=== [%s] %s ===\n' "$(date +%H:%M:%S)" "$*"; }
note() { printf '%s\n' "$*"; }
fail() { printf '\nPROTOTYPE FAILURE: %s\n' "$*" >&2; exit 1; }

assert_contains() {
  local haystack="$1" needle="$2" what="$3"
  if ! grep -Fq -- "$needle" <<<"$haystack"; then
    printf 'Expected output (%s):\n%s\n' "$what" "$haystack" >&2
    fail "missing expected text: $needle ($what)"
  fi
}

assert_not_contains() {
  local haystack="$1" needle="$2" what="$3"
  if grep -Fq -- "$needle" <<<"$haystack"; then
    printf 'Unexpected output (%s):\n%s\n' "$what" "$haystack" >&2
    fail "unexpected text: $needle ($what)"
  fi
}

assert_eq() {
  local expected="$1" actual="$2" what="$3"
  if [ "$expected" != "$actual" ]; then
    fail "$what: expected '$expected', got '$actual'"
  fi
}

assert_change() {
  local file="$1" status="$2" path="$3"
  if ! awk -F'\t' -v s="$status" -v p="$path" '$1==s && $2==p {found=1} END{exit !found}' "$file"; then
    printf 'Change list %s:\n' "$file" >&2
    cat "$file" >&2
    fail "expected change $status $path in $file"
  fi
}

assert_no_change_path() {
  local file="$1" path="$2"
  if awk -F'\t' -v p="$path" '$2==p {found=1} END{exit !found}' "$file"; then
    printf 'Change list %s:\n' "$file" >&2
    cat "$file" >&2
    fail "path $path should not be reported as changed"
  fi
}

now_ns() { date +%s%N; }
elapsed_ms() { local start="$1" end="$2"; echo $(( (end - start) / 1000000 )); }

py() { python3 "$HELPER" "$@"; }
p() { podman --log-level=error --cgroup-manager=cgroupfs --events-backend=file "$@"; }

write_file() { # path content
  local path="$1" content="$2"
  mkdir -p "$(dirname "$path")"
  printf '%s\n' "$content" >"$path"
}

lowerdir_of() { # array name -> top-first lowerdir string
  local -n arr="$1"
  local out="" i
  for (( i=${#arr[@]}-1; i>=0; i-- )); do
    out+="${out:+:}${arr[$i]}"
  done
  printf '%s' "$out"
}

layer_manifest_now() {
  {
    echo "# L0"
    py manifest "$L0"
    echo "# L1"
    py manifest "$L1"
    echo "# L2"
    py manifest "$L2"
  }
}

assert_layers_unmodified() {
  if ! cmp -s "$WORK/evidence/layers.manifest" <(layer_manifest_now); then
    fail "an initial Layer directory was modified"
  fi
  note "initial Layer manifests are unchanged (Layers were only read as lower directories)"
}

fuse_mount() { # lowerdir upperdir workdir view
  local lower="$1" upper="$2" workdir="$3" view="$4"
  mkdir -p "$upper" "$workdir" "$view"
  fuse-overlayfs -o "lowerdir=$lower,upperdir=$upper,workdir=$workdir" "$view"
  MOUNTS+=("$view")
}

fuse_unmount() { # view
  local view="$1"
  if awk -v v="$view" '$2==v {found=1} END{exit !found}' /proc/mounts; then
    fusermount3 -u "$view" || fail "could not unmount $view"
  fi
}

wait_running() { # container name
  local name="$1" i
  for i in $(seq 1 60); do
    if p exec "$name" true >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  p logs "$name" 2>&1 || true
  fail "container $name did not reach running state"
}

cleanup() {
  if [ "$CLEANED" = 1 ]; then
    return 0
  fi
  CLEANED=1
  set +e
  if [ -n "${WORK:-}" ]; then
    # Unmount every FUSE view below our temporary root, deepest first.
    while read -r mp; do
      [ -n "$mp" ] && fusermount3 -u "$mp" >/dev/null 2>&1
    done < <(awk -v w="$WORK/" 'index($2,w)==1 {print $2}' /proc/mounts | sort -r)
    # Stop any fuse-overlayfs helper that still belongs to this run.
    while read -r pid; do
      [ -n "$pid" ] && kill "$pid" >/dev/null 2>&1
    done < <(pgrep -f "fuse-overlayfs.*$WORK" 2>/dev/null || true)
    # Remove all containers carrying the prototype label.
    if command -v podman >/dev/null 2>&1; then
      while read -r id; do
        [ -n "$id" ] && p rm -f -t 0 "$id" >/dev/null 2>&1
      done < <(p ps -aq --filter "label=$LABEL" 2>/dev/null || true)
      # Reset the throwaway Podman storage (graphRoot and runRoot live in $WORK).
      p system reset --force >/dev/null 2>&1
    fi
    chmod -R u+rwX "$WORK" >/dev/null 2>&1
    rm -rf "$WORK" >/dev/null 2>&1
    if [ -n "${RUNTIME_DIR:-}" ]; then
      rm -rf "$RUNTIME_DIR" >/dev/null 2>&1
    fi
    if [ -e "$WORK" ]; then
      printf 'CLEANUP FAILURE: temporary root still exists: %s\n' "$WORK" >&2
      CLEANUP_OK=0
    elif [ -n "${RUNTIME_DIR:-}" ] && [ -e "$RUNTIME_DIR" ]; then
      printf 'CLEANUP FAILURE: runtime root still exists: %s\n' "$RUNTIME_DIR" >&2
      CLEANUP_OK=0
    else
      CLEANUP_OK=1
    fi
  else
    CLEANUP_OK=1
  fi
}

on_exit() {
  local rc=$?
  trap - EXIT
  set +e
  cleanup
  if [ "$rc" -eq 0 ] && [ "$CLEANUP_OK" != 1 ]; then
    rc=1
  fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

# ---------------------------------------------------------------------------

preflight() {
  say "Preflight: host, Podman and tools"

  local missing=0 tool
  for tool in podman python3 fuse-overlayfs fusermount3 cp diff sha256sum find du awk; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      printf 'missing required tool: %s\n' "$tool" >&2
      missing=1
    fi
  done
  [ "$missing" = 0 ] || fail "install the missing tools before running the prototype (rootless Podman and fuse-overlayfs are required)"

  local base="${PAT_A_MAT_HOME:-$REPO_ROOT}"
  [ -d "$base" ] || fail "temporary root parent does not exist: $base"
  WORK="$(mktemp -d "$base/.prototype-01-tmp.XXXXXX")"

  # Rootless Podman's runroot must be short: a long path pushes conmon's Unix
  # socket over the 108-byte sun_path limit and makes every podman run take
  # about 20 seconds.  Keep the storage root under WORK but the runtime root
  # under /tmp, and delete it in cleanup.
  RUNTIME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/p01r.XXXXXX")"
  chmod 700 "$RUNTIME_DIR"

  export XDG_DATA_HOME="$WORK/podman/data"
  export XDG_RUNTIME_DIR="$RUNTIME_DIR"
  mkdir -p "$XDG_DATA_HOME"

  note "temporary root: $WORK"
  note "Podman runtime root (short path for conmon sockets): $XDG_RUNTIME_DIR (${#XDG_RUNTIME_DIR} chars)"
  note "podman: $(podman --version)"
  note "kernel: $(uname -srmo)"
  note "distro: $(. /etc/os-release 2>/dev/null && printf '%s %s' "${NAME:-unknown}" "${VERSION_ID:-unknown}")"
  note "fuse-overlayfs: $(fuse-overlayfs --version 2>&1 | tr '\n' ' ')"
  note "python3: $(python3 --version)"
  note "uid/gid: $(id)"
  note "subuid: $(grep -E "^$(id -un):" /etc/subuid 2>/dev/null || echo 'none')"
  note "subgid: $(grep -E "^$(id -gn):" /etc/subgid 2>/dev/null || echo 'none')"
  note "/dev/fuse: $(ls -l /dev/fuse 2>&1 || true)"
  note "max_user_namespaces: $(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo unknown)"
  note "unprivileged_userns_clone: $(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 'sysctl not present')"
  note "user_allow_other in /etc/fuse.conf: $(grep -E '^[[:space:]]*user_allow_other' /etc/fuse.conf 2>/dev/null || echo 'not enabled')"

  local info
  info="$(p info --format 'rootless={{.Host.Security.Rootless}} cgroupManager={{.Host.CgroupManager}} graphDriver={{.Store.GraphDriverName}} graphRoot={{.Store.GraphRoot}} runRoot={{.Store.RunRoot}} kernel={{.Host.Kernel}}')" || {
    fail "rootless Podman is not usable on this host (podman info failed)"
  }
  note "podman info: $info"
  assert_contains "$info" "rootless=true" "rootless podman"
  assert_contains "$info" "graphRoot=$WORK/" "temporary Podman graphRoot"

  # Pull once into the temporary storage; cleanup deletes it again.
  local pull_out
  if ! pull_out="$(p pull "$IMAGE" 2>&1)"; then
    printf '%s\n' "$pull_out" >&2
    fail "could not pull $IMAGE"
  fi
  note "pulled $IMAGE into temporary Podman storage"

  # Rootless Podman proof before doing anything else.
  local run_out
  run_out="$(p run --rm --label "$LABEL" "$IMAGE" sh -c 'echo podman-rootless-ok; id -u')" || fail "rootless Podman cannot start a container"
  printf '%s\n' "$run_out"
  assert_contains "$run_out" "podman-rootless-ok" "container proof"
  assert_contains "$run_out" "0" "container root uid"
}

build_layers() {
  say "Build a stack of three read-only Layers"

  local layers="$WORK/layers"
  mkdir -p "$layers"
  L0="$layers/L0-base"
  L1="$layers/L1-upper"
  L2="$layers/L2-top"

  write_file "$L0/README.md" "base README"
  write_file "$L0/shared.txt" "base shared"
  write_file "$L0/base-only.txt" "base only file"
  write_file "$L0/stack.txt" "L0"
  write_file "$L0/docs/guide.txt" "guide from L0"
  write_file "$L0/op/x.txt" "op x from L0"
  write_file "$L0/op/y.txt" "op y from L0"
  write_file "$L0/keep/one.txt" "keep one"
  write_file "$L0/keep/two.txt" "keep two"

  write_file "$L1/L1.txt" "from L1"
  write_file "$L1/stack.txt" "L1"
  write_file "$L1/l1-only.txt" "only in L1"

  write_file "$L2/L2.txt" "from L2"
  write_file "$L2/stack.txt" "L2"
  write_file "$L2/docs/guide.txt" "guide from L2"

  find "$L0" "$L1" "$L2" -type d -exec chmod 755 {} +
  find "$L0" "$L1" "$L2" -type f -exec chmod 644 {} +

  BASE_STACK=("$L0" "$L1" "$L2")
  STACK=("$L0" "$L1" "$L2")

  mkdir -p "$WORK/evidence"
  layer_manifest_now >"$WORK/evidence/layers.manifest"

  note "Layers (bottom to top):"
  local layer
  for layer in "${STACK[@]}"; do
    note "  $(basename "$layer") ($(find "$layer" -type f | wc -l) files)"
  done
  note "lowerdir order (top first): $(lowerdir_of STACK)"
  note "Layers are only ever mounted as read-only lower directories; their manifests are checked before and after"

  say "Stack of read-only Layers seen from inside a Container"
  local upper="$WORK/tmp/stack-upper" workdir="$WORK/tmp/stack-work" view="$WORK/tmp/stack-view"
  fuse_mount "$(lowerdir_of STACK)" "$upper" "$workdir" "$view"
  local out
  out="$(p run --rm --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sh -c '
    set -e
    echo "stack.txt=$(cat /sandbox/stack.txt)"
    echo "L1.txt=$(cat /sandbox/L1.txt)"
    echo "L2.txt=$(cat /sandbox/L2.txt)"
    echo "l1-only=$(cat /sandbox/l1-only.txt)"
    echo "guide=$(cat /sandbox/docs/guide.txt)"
    echo "op-x=$(cat /sandbox/op/x.txt)"
    echo "README=$(cat /sandbox/README.md)"
    ls -1 /sandbox
  ')" || fail "container could not read the Layer stack"
  printf '%s\n' "$out"
  assert_contains "$out" "stack.txt=L2" "top layer wins"
  assert_contains "$out" "L1.txt=from L1" "layer L1 contributes"
  assert_contains "$out" "L2.txt=from L2" "layer L2 contributes"
  assert_contains "$out" "l1-only=only in L1" "L1 file visible"
  assert_contains "$out" "guide=guide from L2" "L2 override visible"
  assert_contains "$out" "op-x=op x from L0" "L0 nested file visible"
  fuse_unmount "$view"
}

worker_overlay() {
  say "Worker Overlay: persistent upper directory mounted into a Container"

  local upper="$WORK/overlays/worker/upper"
  local workdir="$WORK/overlays/worker/work"
  local view="$WORK/overlays/worker/view"
  WORKER_UPPER="$upper"
  WORKER_VIEW="$view"
  fuse_mount "$(lowerdir_of STACK)" "$upper" "$workdir" "$view"

  local script out
  script=$(cat <<'EOS'
set -e
echo "container-id=$(id -u):$(id -g)"
echo "before: stack=$(cat /sandbox/stack.txt) shared=$(cat /sandbox/shared.txt) l1only=$(cat /sandbox/l1-only.txt)"
echo "worker edit of shared" > /sandbox/shared.txt
mkdir -p /sandbox/work
echo "worker new file" > /sandbox/work/new.txt
rm /sandbox/base-only.txt
rm /sandbox/l1-only.txt
rm -rf /sandbox/op
mkdir /sandbox/op
echo "op z from worker" > /sandbox/op/z.txt
echo "temporary" > /sandbox/temp-added.txt
rm /sandbox/temp-added.txt
echo "appended by worker" >> /sandbox/docs/guide.txt
echo "after: shared=$(cat /sandbox/shared.txt)"
echo "after: work=$(cat /sandbox/work/new.txt)"
echo "after: opz=$(cat /sandbox/op/z.txt)"
echo "after: guide=$(cat /sandbox/docs/guide.txt)"
echo "after: stack=$(cat /sandbox/stack.txt)"
[ ! -e /sandbox/base-only.txt ] || { echo "base-only.txt still visible"; exit 1; }
[ ! -e /sandbox/l1-only.txt ] || { echo "l1-only.txt still visible"; exit 1; }
[ ! -e /sandbox/op/x.txt ] || { echo "op/x.txt still visible"; exit 1; }
[ ! -e /sandbox/temp-added.txt ] || { echo "temp-added.txt still visible"; exit 1; }
ls -1 /sandbox
EOS
)
  out="$(p run --rm --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sh -c "$script")" || fail "worker Overlay container failed"
  printf '%s\n' "$out"
  assert_contains "$out" "container-id=0:0" "rootless container runs as root inside"
  assert_contains "$out" "after: shared=worker edit of shared" "worker overwrote shared.txt"
  assert_contains "$out" "after: work=worker new file" "worker created file"
  assert_contains "$out" "after: opz=op z from worker" "worker created opaque directory file"
  assert_contains "$out" "after: guide=guide from L2" "worker appended to lower file"
  assert_contains "$out" "appended by worker" "worker append visible"
  assert_contains "$out" "after: stack=L2" "lower layer untouched"

  # The upper directory is a persistent host directory. Show its entries.
  local upper_listing
  upper_listing="$(py inspect "$upper")"
  note "host upper directory contents (whiteout nodes and opaque markers visible):"
  printf '%s\n' "$upper_listing"
  assert_contains "$upper_listing" "WHITEOUT(0/0)" "whiteout node in upper"
  assert_contains "$upper_listing" "OPAQUE(user.fuseoverlayfs.opaque=y)" "opaque marker in upper"
  assert_contains "$upper_listing" "base-only.txt" "base-only whiteout present in upper"
  assert_contains "$upper_listing" "l1-only.txt" "l1-only whiteout present in upper"
  assert_not_contains "$upper_listing" "temp-added.txt" "no trace of added-then-deleted file"

  # Non-root Container users cannot access a fuse-overlayfs mount without
  # user_allow_other in /etc/fuse.conf. Record the observed behaviour.
  note "uid/gid check: Container --user 1000 against the fuse-overlayfs bind mount"
  local rc=0
  set +e
  local nonroot_out
  nonroot_out="$(p run --rm --label "$LABEL" --user 1000:1000 -v "$view:/sandbox:rw" "$IMAGE" sh -c 'id; cat /sandbox/stack.txt' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$nonroot_out"
  if [ "$rc" -eq 0 ]; then
    fail "expected non-root Container uid 1000 to be denied by fuse-overlayfs without user_allow_other"
  fi
  note "recorded: fuse-overlayfs denies non-root Container uid 1000 (rc=$rc); user_allow_other is not enabled on this host"

  note "uid/gid check: Container --userns=keep-id against the fuse-overlayfs bind mount"
  rc=0
  set +e
  local keepid_out
  keepid_out="$(p run --rm --label "$LABEL" --userns=keep-id -v "$view:/sandbox:rw" "$IMAGE" sh -c 'id; cat /sandbox/stack.txt' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$keepid_out"
  if [ "$rc" -eq 0 ]; then
    fail "expected --userns=keep-id Container start to fail on the fuse-overlayfs bind mount"
  fi
  note "recorded: --userns=keep-id fails before the Container starts (rc=$rc)"

  fuse_unmount "$view"

  say "Changed-path detection on the Worker Overlay upper directory"
  local changes="$WORK/evidence/worker.changes"
  mkdir -p "$WORK/evidence"
  py changes "$upper" --lower "$(lowerdir_of STACK)" --format lines >"$changes"
  py changes "$upper" --lower "$(lowerdir_of STACK)"
  assert_change "$changes" "M" "shared.txt"
  assert_change "$changes" "M" "docs/guide.txt"
  assert_change "$changes" "A" "work/new.txt"
  assert_change "$changes" "A" "op/z.txt"
  assert_change "$changes" "O" "op"
  assert_change "$changes" "D" "base-only.txt"
  assert_change "$changes" "D" "l1-only.txt"
  assert_no_change_path "$changes" "temp-added.txt"
  assert_no_change_path "$changes" "stack.txt"
  assert_no_change_path "$changes" "L2.txt"
  assert_no_change_path "$changes" "docs"
  assert_no_change_path "$changes" "keep/one.txt"
  [ -f "$L1/l1-only.txt" ] || fail "l1-only.txt must exist in the upper Layer L1"
  [ ! -e "$L0/l1-only.txt" ] || fail "l1-only.txt must not exist in the base Layer L0"
  note "deleted l1-only.txt existed only in the upper Layer L1, not in the base Layer L0; the whiteout reports it"
}

freeze_checkpoint() {
  say "Freeze the upper directory into a Checkpoint Layer"

  CHECKPOINTS="$WORK/checkpoints"
  mkdir -p "$CHECKPOINTS"
  CKPT_WORKER="$CHECKPOINTS/C-worker"
  local freeze_out
  freeze_out="$(py freeze "$WORKER_UPPER" "$CKPT_WORKER")"
  note "$freeze_out"
  note "Checkpoint manifest (saved for immutability checks):"
  printf '%s\n' "$(py manifest "$CKPT_WORKER")" >"$WORK/evidence/checkpoint-worker.manifest"
  note "  $(wc -l <"$WORK/evidence/checkpoint-worker.manifest") entries; sha256 $(sha256sum "$WORK/evidence/checkpoint-worker.manifest" | awk '{print $1}')"
  note "  Checkpoint entries:"
  py inspect "$CKPT_WORKER"
  if [ -e "$CKPT_WORKER/README.md" ]; then
    fail "Checkpoint should hold only the Overlay delta, not the whole Sandbox"
  fi
  assert_contains "$(py inspect "$CKPT_WORKER")" "WHITEOUT(0/0)" "Checkpoint keeps whiteout"

  local checkpoint_changes="$WORK/evidence/checkpoint-worker.changes"
  py changes "$CKPT_WORKER" --lower "$(lowerdir_of STACK)" --format lines >"$checkpoint_changes"
  if ! diff -u "$WORK/evidence/worker.changes" "$checkpoint_changes"; then
    fail "Checkpoint change detection differs from the Overlay upper directory"
  fi
  note "Checkpoint changed-path detection matches the Worker Overlay exactly"

  # A new Layer can be mounted from the Checkpoint (this is the Review view
  # stack used in the next step).
  REVIEW_STACK=("${STACK[@]}" "$CKPT_WORKER")
  note "Checkpoint as top Layer lowerdir: $(lowerdir_of REVIEW_STACK)"
}

review_view() {
  say "Fresh Review view on the Checkpoint; its writes are discarded"

  local r1="$WORK/views/review1"
  local view="$r1/view"
  fuse_mount "$(lowerdir_of REVIEW_STACK)" "$r1/upper" "$r1/work" "$view"

  local script out
  script=$(cat <<'EOS'
set -e
echo "review sees: stack=$(cat /sandbox/stack.txt)"
echo "review sees: shared=$(cat /sandbox/shared.txt)"
echo "review sees: work=$(cat /sandbox/work/new.txt)"
echo "review sees: opz=$(cat /sandbox/op/z.txt)"
echo "review sees: guide=$(cat /sandbox/docs/guide.txt)"
echo "review sees: keep-one=$(cat /sandbox/keep/one.txt)"
[ ! -e /sandbox/base-only.txt ] || { echo "base-only.txt leaked into review"; exit 1; }
[ ! -e /sandbox/l1-only.txt ] || { echo "l1-only.txt leaked into review"; exit 1; }
[ ! -e /sandbox/op/x.txt ] || { echo "op/x.txt leaked through opaque directory"; exit 1; }
echo "review scratch written" > /sandbox/review-scratch.txt
echo "review tampered with shared" > /sandbox/shared.txt
rm /sandbox/keep/one.txt
echo "review now sees: shared=$(cat /sandbox/shared.txt)"
echo "review now sees: scratch=$(cat /sandbox/review-scratch.txt)"
[ ! -e /sandbox/keep/one.txt ] || { echo "review deletion failed"; exit 1; }
ls -1 /sandbox
EOS
)
  out="$(p run --rm --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sh -c "$script")" || fail "Review view container failed"
  printf '%s\n' "$out"
  assert_contains "$out" "review sees: shared=worker edit of shared" "Review view starts on Checkpoint"
  assert_contains "$out" "review sees: work=worker new file" "Checkpoint added file visible"
  assert_contains "$out" "review sees: opz=op z from worker" "Checkpoint opaque file visible"
  assert_contains "$out" "review sees: keep-one=keep one" "unchanged lower file visible"
  assert_contains "$out" "review now sees: shared=review tampered with shared" "Review view write succeeds"
  assert_contains "$out" "review now sees: scratch=review scratch written" "Review scratch visible in the same view"
  assert_not_contains "$out" "base-only.txt leaked" "Checkpoint hides deleted file"

  local review_upper_listing
  review_upper_listing="$(py inspect "$r1/upper")"
  note "Review view upper directory (discarded after this container is gone):"
  printf '%s\n' "$review_upper_listing"
  assert_contains "$review_upper_listing" "review-scratch.txt" "Review scratch recorded in review upper"
  assert_contains "$review_upper_listing" "WHITEOUT(0/0)" "Review deletion recorded as whiteout"

  fuse_unmount "$view"
  # Discard the Review view upper directory.
  rm -rf "$r1"

  # Checkpoint did not change because of the Review view writes.
  if ! cmp -s "$WORK/evidence/checkpoint-worker.manifest" <(py manifest "$CKPT_WORKER"); then
    fail "Checkpoint was mutated by the Review view"
  fi
  note "Checkpoint manifest is byte-identical after the Review view wrote and deleted files"
  if [ -e "$CKPT_WORKER/review-scratch.txt" ]; then
    fail "Review scratch file appeared inside the Checkpoint"
  fi

  # A fresh Review view gets a new empty upper directory.
  local r2="$WORK/views/review2"
  local view2="$r2/view"
  fuse_mount "$(lowerdir_of REVIEW_STACK)" "$r2/upper" "$r2/work" "$view2"
  local script2 out2
  script2=$(cat <<'EOS'
set -e
echo "fresh review sees: shared=$(cat /sandbox/shared.txt)"
echo "fresh review sees: keep-one=$(cat /sandbox/keep/one.txt)"
if [ -e /sandbox/review-scratch.txt ]; then echo "ERROR scratch persisted"; exit 1; fi
echo "fresh review scratch: absent"
[ ! -e /sandbox/op/x.txt ] || { echo "ERROR opaque leaked"; exit 1; }
echo "fresh review opaque: hidden"
EOS
)
  out2="$(p run --rm --label "$LABEL" -v "$view2:/sandbox:rw" "$IMAGE" sh -c "$script2")" || fail "Second Review view container failed"
  printf '%s\n' "$out2"
  assert_contains "$out2" "fresh review sees: shared=worker edit of shared" "second Review view does not see tampering"
  assert_contains "$out2" "fresh review sees: keep-one=keep one" "second Review view does not see review deletion"
  assert_contains "$out2" "fresh review scratch: absent" "Review scratch discarded"
  assert_contains "$out2" "fresh review opaque: hidden" "opaque directory still hides lower files"
  fuse_unmount "$view2"
  rm -rf "$r2"
  if ! cmp -s "$WORK/evidence/checkpoint-worker.manifest" <(py manifest "$CKPT_WORKER"); then
    fail "Checkpoint was mutated by the second Review view"
  fi
  assert_layers_unmodified
}

parallel_and_reattach() {
  say "Two Containers at once on two different Overlays over the same lower stack, then re-attach after removal"

  local a="$WORK/overlays/parallel-a"
  local b="$WORK/overlays/parallel-b"
  local lower
  lower="$(lowerdir_of BASE_STACK)"
  fuse_mount "$lower" "$a/upper" "$a/work" "$a/view"
  fuse_mount "$lower" "$b/upper" "$b/work" "$b/view"
  note "two fuse-overlayfs mounts share the same lower directories:"
  grep -F "$WORK/overlays/parallel" /proc/mounts | sed 's/^/  /'

  local name_a="${RUN_ID}-parallel-a"
  local name_b="${RUN_ID}-parallel-b"
  p run -d --label "$LABEL" --name "$name_a" -v "$a/view:/sandbox:rw" "$IMAGE" sleep infinity >/dev/null
  p run -d --label "$LABEL" --name "$name_b" -v "$b/view:/sandbox:rw" "$IMAGE" sleep infinity >/dev/null
  wait_running "$name_a"
  wait_running "$name_b"

  # Write in both Containers at the same time.
  p exec "$name_a" sh -c 'echo from-a > /sandbox/shared.txt; echo only-a > /sandbox/only-a.txt; echo a-done' >"$WORK/evidence/parallel-a.out" 2>&1 &
  local pid_a=$!
  p exec "$name_b" sh -c 'echo from-b > /sandbox/shared.txt; echo only-b > /sandbox/only-b.txt; echo b-done' >"$WORK/evidence/parallel-b.out" 2>&1 &
  local pid_b=$!
  wait "$pid_a"
  wait "$pid_b"
  cat "$WORK/evidence/parallel-a.out" "$WORK/evidence/parallel-b.out"
  assert_contains "$(cat "$WORK/evidence/parallel-a.out")" "a-done" "parallel Container A write"
  assert_contains "$(cat "$WORK/evidence/parallel-b.out")" "b-done" "parallel Container B write"

  local out_a out_b
  out_a="$(p exec "$name_a" sh -c 'echo "a sees shared=$(cat /sandbox/shared.txt)"; if [ -e /sandbox/only-b.txt ]; then echo "a sees only-b"; else echo "a does not see only-b"; fi')"
  out_b="$(p exec "$name_b" sh -c 'echo "b sees shared=$(cat /sandbox/shared.txt)"; if [ -e /sandbox/only-a.txt ]; then echo "b sees only-a"; else echo "b does not see only-a"; fi')"
  printf '%s\n' "$out_a" "$out_b"
  assert_contains "$out_a" "a sees shared=from-a" "Overlay A keeps its own write"
  assert_contains "$out_a" "a does not see only-b" "Overlay A isolated from B"
  assert_contains "$out_b" "b sees shared=from-b" "Overlay B keeps its own write"
  assert_contains "$out_b" "b does not see only-a" "Overlay B isolated from A"
  [ -f "$a/upper/only-a.txt" ] || fail "Overlay A upper is missing only-a.txt"
  [ -f "$b/upper/only-b.txt" ] || fail "Overlay B upper is missing only-b.txt"
  [ ! -e "$a/upper/only-b.txt" ] || fail "Overlay A upper contains B's file"
  [ ! -e "$b/upper/only-a.txt" ] || fail "Overlay B upper contains A's file"
  note "host uppers are separate: A=$(ls -1 "$a/upper" | tr '\n' ' ') | B=$(ls -1 "$b/upper" | tr '\n' ' ')"

  # Re-attach Overlay A to a fresh Container after the previous one is removed.
  p rm -f -t 0 "$name_a" >/dev/null
  [ -f "$a/view/only-a.txt" ] || fail "Overlay A view did not persist after Container removal"
  note "Container A removed; host fuse-overlayfs mount and upper directory still hold its files"
  local name_a2="${RUN_ID}-parallel-a2"
  p run -d --label "$LABEL" --name "$name_a2" -v "$a/view:/sandbox:rw" "$IMAGE" sleep infinity >/dev/null
  wait_running "$name_a2"
  local out_a2
  out_a2="$(p exec "$name_a2" sh -c 'echo "reattached container sees only-a=$(cat /sandbox/only-a.txt) shared=$(cat /sandbox/shared.txt)"; echo after-reattach >> /sandbox/only-a.txt; cat /sandbox/only-a.txt')"
  printf '%s\n' "$out_a2"
  assert_contains "$out_a2" "reattached container sees only-a=only-a shared=from-a" "Overlay re-attached to a fresh Container"
  assert_contains "$out_a2" "after-reattach" "re-attached Container can write"
  grep -Fq "after-reattach" "$a/upper/only-a.txt" || fail "re-attached write did not reach host upper"

  p rm -f -t 0 "$name_b" "$name_a2" >/dev/null
  fuse_unmount "$a/view"
  fuse_unmount "$b/view"
  rm -rf "$a" "$b"
}

integration() {
  say "Integrating Checkpoints as new top Layers (fast-forward only)"

  # A disjoint Checkpoint branching from the same base stack.
  local o="$WORK/overlays/other"
  fuse_mount "$(lowerdir_of BASE_STACK)" "$o/upper" "$o/work" "$o/view"
  local out
  out="$(p run --rm --label "$LABEL" -v "$o/view:/sandbox:rw" "$IMAGE" sh -c 'echo "other worker file" > /sandbox/other-work.txt; cat /sandbox/other-work.txt')" || fail "other Overlay container failed"
  printf 'other Overlay wrote: %s\n' "$out"
  fuse_unmount "$o/view"
  rm -rf "$o/view" "$o/work"

  CKPT_OTHER="$CHECKPOINTS/C-other"
  note "$(py freeze "$o/upper" "$CKPT_OTHER")"
  py manifest "$CKPT_OTHER" >"$WORK/evidence/checkpoint-other.manifest"
  rm -rf "$o/upper"
  py changes "$CKPT_OTHER" --lower "$(lowerdir_of BASE_STACK)" --format lines >"$WORK/evidence/checkpoint-other.changes"
  note "Changes in Checkpoint C-other:"
  sed 's/^/  /' "$WORK/evidence/checkpoint-other.changes"
  assert_change "$WORK/evidence/checkpoint-other.changes" "A" "other-work.txt"

  # Helper: union of changed paths of the delta Layers added above a base.
  changed_paths_of_layers() { # change files...
    local f
    for f in "$@"; do
      awk -F'\t' '{print $2}' "$f"
    done | sort -u
  }

  # Integrate C-other first.
  local layer_paths other_paths overlap
  layer_paths="$(changed_paths_of_layers "$WORK/evidence/checkpoint-other.changes")"
  STACK+=("$CKPT_OTHER")
  note "Integration applied: C-other is now a top Layer (stack bottom to top: $(for x in "${STACK[@]}"; do printf '%s ' "$(basename "$x")"; done))"

  # Integrate the worker Checkpoint; only C-other was added since its base.
  other_paths="$(changed_paths_of_layers "$WORK/evidence/checkpoint-other.changes")"
  overlap="$(comm -12 <(awk -F'\t' '{print $2}' "$WORK/evidence/checkpoint-worker.changes" | sort -u) <(printf '%s\n' "$other_paths" | sed '/^$/d'))"
  if [ -n "$overlap" ]; then
    printf 'overlap:\n%s\n' "$overlap" >&2
    fail "disjoint Checkpoints reported an overlap"
  fi
  note "No changed path overlap between C-worker and the Layers added above its base (C-other)"
  STACK+=("$CKPT_WORKER")
  note "Integration applied: C-worker is now a top Layer"
  note "integrated stack (bottom to top): $(for x in "${STACK[@]}"; do printf '%s ' "$(basename "$x")"; done)"
  if ! cmp -s "$WORK/evidence/checkpoint-worker.manifest" <(py manifest "$CKPT_WORKER"); then
    fail "C-worker manifest changed during Integration"
  fi
  if ! cmp -s "$WORK/evidence/checkpoint-other.manifest" <(py manifest "$CKPT_OTHER"); then
    fail "C-other manifest changed during Integration"
  fi
  note "Checkpoint manifests still byte-identical after Integration"

  # Minimal fast-forward Conflict check: another Overlay based on the same
  # original stack also edits shared.txt, which C-worker changed.
  local c="$WORK/overlays/conflict"
  fuse_mount "$(lowerdir_of BASE_STACK)" "$c/upper" "$c/work" "$c/view"
  out="$(p run --rm --label "$LABEL" -v "$c/view:/sandbox:rw" "$IMAGE" sh -c 'echo "conflict worker edit" > /sandbox/shared.txt; cat /sandbox/shared.txt')" || fail "conflicting Overlay container failed"
  printf 'conflicting Overlay wrote: %s\n' "$out"
  fuse_unmount "$c/view"
  rm -rf "$c/view" "$c/work"
  CKPT_CONFLICT="$CHECKPOINTS/C-conflict"
  note "$(py freeze "$c/upper" "$CKPT_CONFLICT")"
  rm -rf "$c/upper"
  py changes "$CKPT_CONFLICT" --lower "$(lowerdir_of BASE_STACK)" --format lines >"$WORK/evidence/checkpoint-conflict.changes"
  note "Changes in Checkpoint C-conflict:"
  sed 's/^/  /' "$WORK/evidence/checkpoint-conflict.changes"
  assert_change "$WORK/evidence/checkpoint-conflict.changes" "M" "shared.txt"

  local above_paths conflict_paths conflict_overlap
  above_paths="$(changed_paths_of_layers "$WORK/evidence/checkpoint-other.changes" "$WORK/evidence/checkpoint-worker.changes")"
  conflict_paths="$(awk -F'\t' '{print $2}' "$WORK/evidence/checkpoint-conflict.changes" | sort -u)"
  conflict_overlap="$(comm -12 <(printf '%s\n' "$above_paths" | sed '/^$/d') <(printf '%s\n' "$conflict_paths" | sed '/^$/d'))"
  if [ -z "$conflict_overlap" ]; then
    fail "expected a Conflict on shared.txt"
  fi
  # Note: this prototype checks exact path overlap only.  Ticket 06 owns full
  # Conflict semantics (directories, opaque directories, cache paths, gitignore).
  printf 'integration refused; Conflict paths:\n'
  printf '%s\n' "$conflict_overlap" | sed 's/^/  /'
  assert_contains "$conflict_overlap" "shared.txt" "Conflict path shared.txt"
  assert_eq "5" "${#STACK[@]}" "conflicting Checkpoint was not integrated"

  # Mount the integrated stack in a fresh Container.
  local view="$WORK/tmp/integrated-view"
  fuse_mount "$(lowerdir_of STACK)" "$WORK/tmp/integrated-upper" "$WORK/tmp/integrated-work" "$view"
  local integrated
  integrated="$(p run --rm --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sh -c '
    set -e
    echo "integrated shared=$(cat /sandbox/shared.txt)"
    echo "integrated other=$(cat /sandbox/other-work.txt)"
    echo "integrated work=$(cat /sandbox/work/new.txt)"
    echo "integrated opz=$(cat /sandbox/op/z.txt)"
    echo "integrated guide=$(cat /sandbox/docs/guide.txt)"
    echo "integrated keep-one=$(cat /sandbox/keep/one.txt)"
    echo "integrated stack=$(cat /sandbox/stack.txt)"
    [ ! -e /sandbox/base-only.txt ] || { echo "base-only.txt back"; exit 1; }
    [ ! -e /sandbox/l1-only.txt ] || { echo "l1-only.txt back"; exit 1; }
    [ ! -e /sandbox/op/x.txt ] || { echo "op/x.txt back"; exit 1; }
    [ ! -e /sandbox/review-scratch.txt ] || { echo "review scratch leaked"; exit 1; }
    echo "integrated view ok"
  ')" || fail "integrated stack container failed"
  printf '%s\n' "$integrated"
  assert_contains "$integrated" "integrated shared=worker edit of shared" "integrated worker edit"
  assert_contains "$integrated" "integrated other=other worker file" "integrated C-other"
  assert_contains "$integrated" "integrated work=worker new file" "integrated new file"
  assert_contains "$integrated" "integrated opz=op z from worker" "integrated opaque file"
  assert_contains "$integrated" "integrated guide=guide from L2" "integrated appended guide"
  assert_contains "$integrated" "integrated keep-one=keep one" "review deletion not integrated"
  assert_contains "$integrated" "integrated view ok" "integrated view assertions"
  fuse_unmount "$view"
  rm -rf "$WORK/tmp/integrated-upper" "$WORK/tmp/integrated-work"
  assert_layers_unmodified
}

flatten_stack() {
  say "Flatten the integrated stack into a single Layer"

  # Flattening happens at a safe point: no FUSE views under WORK may be mounted.
  local mounted
  mounted="$(awk -v w="$WORK/" 'index($2,w)==1 {print $2}' /proc/mounts)"
  if [ -n "$mounted" ]; then
    printf 'active mounts under temporary root:\n%s\n' "$mounted" >&2
    fail "flatten requires no Overlay or Review view mounted"
  fi

  local count_before=${#STACK[@]}
  local fview="$WORK/flatten/view"
  local fupper="$WORK/flatten/upper"
  local fwork="$WORK/flatten/work"
  fuse_mount "$(lowerdir_of STACK)" "$fupper" "$fwork" "$fview"
  note "stack before flatten: $count_before Layers: $(for x in "${STACK[@]}"; do printf '%s ' "$(basename "$x")"; done)"
  note "combined view entries: $(find "$fview" -mindepth 1 | wc -l)"

  local flat="$WORK/flattened-layer"
  local t0 t1 dt
  t0=$(now_ns)
  cp -a "$fview" "$flat"
  t1=$(now_ns)
  note "flattened in $(elapsed_ms "$t0" "$t1") ms; $(du -sh "$flat" | awk '{print $1}') on disk"

  # The flat Layer must not carry overlayfs metadata or whiteout nodes.
  py strip-overlay-meta "$flat"
  local flat_check
  flat_check="$(py check-flat "$flat")" || fail "flattened Layer check failed"
  printf '%s\n' "$flat_check"

  # The flat Layer must match the combined view exactly.
  if ! diff -rq "$fview" "$flat" >/dev/null; then
    fail "flattened Layer differs from the combined view"
  fi
  note "flattened Layer content matches the combined view"
  fuse_unmount "$fview"
  rm -rf "$fupper" "$fwork"

  # Use the flat Layer as a one-Layer stack in a fresh Container.
  STACK=("$flat")
  assert_eq "1" "${#STACK[@]}" "flattened stack layer count"
  local view="$WORK/flatten-check-view"
  fuse_mount "$flat" "$WORK/flatten-check-upper" "$WORK/flatten-check-work" "$view"
  local out
  out="$(p run --rm --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sh -c '
    set -e
    echo "flat shared=$(cat /sandbox/shared.txt)"
    echo "flat other=$(cat /sandbox/other-work.txt)"
    echo "flat opz=$(cat /sandbox/op/z.txt)"
    echo "flat guide=$(cat /sandbox/docs/guide.txt)"
    [ ! -e /sandbox/base-only.txt ] || exit 1
    [ ! -e /sandbox/l1-only.txt ] || exit 1
    [ ! -e /sandbox/op/x.txt ] || exit 1
    echo "flat layer ok"
  ')" || fail "flattened Layer container failed"
  printf '%s\n' "$out"
  assert_contains "$out" "flat shared=worker edit of shared" "flat layer shared"
  assert_contains "$out" "flat other=other worker file" "flat layer other"
  assert_contains "$out" "flat opz=op z from worker" "flat layer opaque result"
  assert_contains "$out" "flat layer ok" "flat layer assertions"
  fuse_unmount "$view"
  rm -rf "$WORK/flatten-check-upper" "$WORK/flatten-check-work"
  assert_layers_unmodified
}

kernel_alternative() {
  say "Alternative mechanism: kernel overlayfs mounted inside the Container"

  local kdir="$WORK/kernel-alt"
  mkdir -p "$kdir"
  local entry="$kdir/entry.sh"
  cat >"$entry" <<'EOS'
#!/bin/sh
set -e
mkdir -p /sandbox
mount -t overlay overlay -o "userxattr,lowerdir=${LOWERDIR},upperdir=/state/upper,workdir=/state/work" /sandbox
exec "$@"
EOS
  chmod 755 "$entry"
  local lower_inside="/layers/L2-top:/layers/L1-upper:/layers/L0-base"

  start_kernel_container() { # name state-dir lowerdir
    local name="$1" state="$2" lower="$3"
    mkdir -p "$state/upper" "$state/work"
    p run -d --name "$name" --cap-add SYS_ADMIN --label "$LABEL" \
      -v "$WORK/layers:/layers:ro" \
      -v "$state:/state:rw" \
      -v "$entry:/entry.sh:ro" \
      -e "LOWERDIR=$lower" \
      --entrypoint /entry.sh "$IMAGE" sleep infinity >/dev/null
    wait_running "$name"
  }

  local ka="${RUN_ID}-kernel-a"
  local kb="${RUN_ID}-kernel-b"
  local state_a="$kdir/a"
  local state_b="$kdir/b"
  start_kernel_container "$ka" "$state_a" "$lower_inside"
  start_kernel_container "$kb" "$state_b" "$lower_inside"
  note "kernel-overlayfs Containers started with --cap-add SYS_ADMIN, upper/work under one bind mount"

  local out_a out_b
  out_a="$(p exec "$ka" sh -c '
    set -e
    echo "kernel stack=$(cat /sandbox/stack.txt) L1=$(cat /sandbox/L1.txt) L2=$(cat /sandbox/L2.txt)"
    echo ka > /sandbox/only-ka.txt
    echo "from-ka" > /sandbox/shared.txt
    rm /sandbox/base-only.txt
    rm -rf /sandbox/op
    mkdir /sandbox/op
    echo "kernel op z" > /sandbox/op/z.txt
    echo "kernel edit done"
  ')" || fail "kernel-based Container A failed"
  out_b="$(p exec "$kb" sh -c '
    set -e
    echo "kb sees shared=$(cat /sandbox/shared.txt)"
    if [ -e /sandbox/only-ka.txt ]; then echo "kb sees only-ka"; exit 1; else echo "kb isolated"; fi
    echo only-kb > /sandbox/only-kb.txt
    echo "from-kb" > /sandbox/shared.txt
    echo "kb edit done"
  ')" || fail "kernel-based Container B failed"
  printf '%s\n' "$out_a" "$out_b"
  assert_contains "$out_a" "kernel stack=L2 L1=from L1 L2=from L2" "kernel mount stacks layers"
  assert_contains "$out_a" "kernel edit done" "kernel Container writes"
  assert_contains "$out_b" "kb sees shared=base shared" "kernel second Container starts from same lower stack"
  assert_contains "$out_b" "kb isolated" "kernel Overlays isolated"
  local out_a2
  out_a2="$(p exec "$ka" sh -c 'echo "ka sees shared=$(cat /sandbox/shared.txt)"; if [ -e /sandbox/only-kb.txt ]; then echo "ka sees only-kb"; exit 1; else echo "ka isolated"; fi')"
  printf '%s\n' "$out_a2"
  assert_contains "$out_a2" "ka sees shared=from-ka" "kernel Overlay A unchanged by B"
  assert_contains "$out_a2" "ka isolated" "kernel Overlays isolated (A view)"

  # Re-attach the same upper/work state to a fresh Container after removal.
  p rm -f -t 0 "$ka" >/dev/null
  local ka2="${RUN_ID}-kernel-a2"
  start_kernel_container "$ka2" "$state_a" "$lower_inside"
  local reattach
  reattach="$(p exec "$ka2" sh -c 'cat /sandbox/only-ka.txt; cat /sandbox/shared.txt; echo post > /sandbox/reattach.txt; echo reattached')" || fail "kernel Overlay re-attach failed"
  printf '%s\n' "$reattach"
  assert_contains "$reattach" "ka" "kernel re-attach sees earlier write"
  assert_contains "$reattach" "from-ka" "kernel re-attach keeps shared edit"
  grep -Fq "post" "$state_a/upper/reattach.txt" || fail "kernel re-attach write missing from host upper"
  note "kernel-based Overlay re-attached to a fresh Container with the same upper directory"

  # Whiteout and opaque metadata produced by kernel overlayfs inside the Container.
  local upper_listing
  upper_listing="$(py inspect "$state_a/upper")"
  note "kernel-format upper directory:"
  printf '%s\n' "$upper_listing"
  assert_contains "$upper_listing" "WHITEOUT(0/0)" "kernel whiteout node"
  assert_contains "$upper_listing" "OPAQUE(user.overlay.opaque=y)" "kernel opaque xattr"

  # Non-root exec can read world-readable files under kernel overlayfs.
  local rc=0
  set +e
  local nr_out
  nr_out="$(p exec --user 1000:1000 "$ka2" sh -c 'id; cat /sandbox/L2.txt; echo x > /sandbox/nonroot.txt' 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$nr_out"
  assert_contains "$nr_out" "uid=1000" "kernel Container non-root exec runs"
  assert_contains "$nr_out" "from L2" "kernel Container non-root exec can read"
  if [ "$rc" -eq 0 ]; then
    fail "expected non-root write to a root-owned sandbox directory to be denied"
  fi
  note "recorded: non-root exec reads world-readable Layers under kernel overlayfs; writing a root-owned directory fails as usual UNIX permissions (rc=$rc)"

  # A Container whose entrypoint would run as non-root cannot mount the Overlay.
  local rc2=0
  set +e
  local nr_start
  nr_start="$(p run --rm --label "$LABEL" --user 1000:1000 --cap-add SYS_ADMIN \
    -v "$WORK/layers:/layers:ro" -v "$state_b:/state:rw" -v "$entry:/entry.sh:ro" \
    -e "LOWERDIR=$lower_inside" --entrypoint /entry.sh "$IMAGE" true 2>&1)"
  rc2=$?
  set -e
  printf '%s\n' "$nr_start"
  if [ "$rc2" -eq 0 ]; then
    fail "expected --user 1000 Container entrypoint mount to fail"
  fi
  note "recorded: the Container main process must be root to mount the Overlay (rc=$rc2)"

  # Freeze the kernel-format upper directory into a Checkpoint Layer.
  CKPT_KERNEL="$CHECKPOINTS/C-kernel"
  note "$(py freeze "$state_a/upper" "$CKPT_KERNEL")"
  py manifest "$CKPT_KERNEL" >"$WORK/evidence/checkpoint-kernel.manifest"
  py changes "$CKPT_KERNEL" --lower "$(lowerdir_of BASE_STACK)" --format lines >"$WORK/evidence/checkpoint-kernel.changes"
  note "kernel Checkpoint changed paths:"
  sed 's/^/  /' "$WORK/evidence/checkpoint-kernel.changes"
  assert_change "$WORK/evidence/checkpoint-kernel.changes" "D" "base-only.txt"
  assert_change "$WORK/evidence/checkpoint-kernel.changes" "O" "op"
  assert_change "$WORK/evidence/checkpoint-kernel.changes" "M" "shared.txt"

  # fuse-overlayfs reads kernel-format Layers correctly.
  local fview="$WORK/kernel-alt/fuse-read-kernel-view"
  fuse_mount "$CKPT_KERNEL:$L2:$L1:$L0" "$WORK/kernel-alt/fuke-upper" "$WORK/kernel-alt/fuke-work" "$fview"
  local fuseread
  fuseread="$(p run --rm --label "$LABEL" -v "$fview:/sandbox:rw" "$IMAGE" sh -c '
    set -e
    echo "fuse reads kernel ckpt: shared=$(cat /sandbox/shared.txt) op=$(ls /sandbox/op | tr "\n" " ") base-only=$([ -e /sandbox/base-only.txt ] && echo present || echo absent)"
  ')" || fail "fuse-overlayfs could not read kernel-format Checkpoint"
  printf '%s\n' "$fuseread"
  assert_contains "$fuseread" "shared=from-ka" "fuse reads kernel format shared"
  assert_contains "$fuseread" "base-only=absent" "fuse reads kernel whiteout"
  assert_contains "$fuseread" "op=z.txt" "fuse reads kernel opaque directory"
  fuse_unmount "$fview"

  # Kernel overlayfs does not understand user.fuseoverlayfs.opaque. Show the
  # leak, then normalize a duplicate Layer and show it works.
  local leak_state="$kdir/leak"
  local leak_name="${RUN_ID}-kernel-leak"
  mkdir -p "$leak_state/upper" "$leak_state/work"
  p run -d --name "$leak_name" --cap-add SYS_ADMIN --label "$LABEL" \
    -v "$WORK/layers:/layers:ro" -v "$CHECKPOINTS:/checkpoints:ro" -v "$leak_state:/state:rw" -v "$entry:/entry.sh:ro" \
    -e "LOWERDIR=/checkpoints/C-worker:/layers/L2-top:/layers/L1-upper:/layers/L0-base" \
    --entrypoint /entry.sh "$IMAGE" sleep infinity >/dev/null
  wait_running "$leak_name"
  local leak_out
  leak_out="$(p exec "$leak_name" sh -c 'ls /sandbox/op | tr "\n" " "; echo; ls -a /sandbox/op')" || fail "kernel container could not mount fuse-format Checkpoint"
  note "kernel overlayfs reading a fuse-overlayfs Checkpoint:"
  printf '%s\n' "$leak_out"
  assert_contains "$leak_out" "x.txt" "kernel overlayfs leaks files hidden by fuse opaque marker"
  p rm -f -t 0 "$leak_name" >/dev/null
  rm -rf "$leak_state"

  local normalized="$CHECKPOINTS/C-worker-kernel-format"
  cp -a "$CKPT_WORKER" "$normalized"
  note "$(py normalize-fuse "$normalized")"
  local norm_state="$kdir/normalized"
  local norm_name="${RUN_ID}-kernel-normalized"
  mkdir -p "$norm_state/upper" "$norm_state/work"
  p run -d --name "$norm_name" --cap-add SYS_ADMIN --label "$LABEL" \
    -v "$WORK/layers:/layers:ro" -v "$CHECKPOINTS:/checkpoints:ro" -v "$norm_state:/state:rw" -v "$entry:/entry.sh:ro" \
    -e "LOWERDIR=/checkpoints/C-worker-kernel-format:/layers/L2-top:/layers/L1-upper:/layers/L0-base" \
    --entrypoint /entry.sh "$IMAGE" sleep infinity >/dev/null
  wait_running "$norm_name"
  local norm_out
  norm_out="$(p exec "$norm_name" sh -c 'echo "normalized op=$(ls /sandbox/op | tr "\n" " ") shared=$(cat /sandbox/shared.txt) base-only=$([ -e /sandbox/base-only.txt ] && echo present || echo absent)"; ls -a /sandbox/op')" || fail "kernel container could not mount normalized Checkpoint"
  note "kernel overlayfs reading the normalized Checkpoint:"
  printf '%s\n' "$norm_out"
  assert_contains "$norm_out" "normalized op=z.txt" "normalized Checkpoint hides lower opaque contents"
  assert_contains "$norm_out" "shared=worker edit of shared" "normalized Checkpoint keeps changes"
  assert_contains "$norm_out" "base-only=absent" "normalized Checkpoint keeps whiteout"
  assert_not_contains "$norm_out" "x.txt" "normalized Checkpoint exposes no leaked lower files"
  p rm -f -t 0 "$norm_name" >/dev/null
  rm -rf "$norm_state"

  p rm -f -t 0 "$kb" "$ka2" >/dev/null
}

layer_limits() {
  say "Lower-layer count limits"

  local lim="$WORK/limits"
  mkdir -p "$lim"
  mkdir -p "$lim/L000"
  echo "marker" > "$lim/L000/marker.txt"
  local i name
  for i in $(seq 1 1099); do
    printf -v name "L%03d" "$i"
    mkdir -p "$lim/$name"
  done

  # fuse-overlayfs with 501 and 1100 lower Layers.
  local n lowers
  for n in 501 1100; do
    lowers="$(python3 - "$lim" "$n" <<'PY'
import sys
lim, n = sys.argv[1], int(sys.argv[2])
print(":".join(f"L{i:03d}" for i in range(n - 1, -1, -1)))
PY
)"
    (cd "$lim" && rm -rf fuse-up fuse-wk fuse-view && mkdir -p fuse-up fuse-wk fuse-view)
    (cd "$lim" && fuse-overlayfs -o "lowerdir=$lowers,upperdir=fuse-up,workdir=fuse-wk" fuse-view) || fail "fuse-overlayfs failed with $n lower Layers"
    [ "$(cat "$lim/fuse-view/marker.txt")" = "marker" ] || fail "fuse-overlayfs view missing marker with $n Layers"
    (cd "$lim" && fusermount3 -u fuse-view)
    note "fuse-overlayfs mounted a stack of $n read-only Layers and read the bottom Layer"
  done

  # Kernel overlayfs inside podman unshare, using relative short lowerdir names.
  for n in 500 501; do
    lowers="$(python3 - "$n" <<'PY'
import sys
n = int(sys.argv[1])
print(":".join(f"L{i:03d}" for i in range(n - 1, -1, -1)))
PY
)"
    rm -rf "$lim/k-up" "$lim/k-wk" "$lim/k-view"
    mkdir -p "$lim/k-up" "$lim/k-wk" "$lim/k-view"
    local rc=0
    set +e
    local kout
    kout="$(p unshare sh -c "cd '$lim' && mount -t overlay overlay -o userxattr,lowerdir=$lowers,upperdir=k-up,workdir=k-wk k-view 2>&1 && cat k-view/marker.txt && umount k-view" 2>&1)"
    rc=$?
    set -e
    if [ "$n" = 500 ]; then
      if [ "$rc" -ne 0 ]; then
        printf '%s\n' "$kout" >&2
        fail "kernel overlayfs should mount 500 lower Layers"
      fi
      assert_contains "$kout" "marker" "kernel 500 layers"
      note "kernel overlayfs mounted a stack of 500 lower Layers and read the bottom Layer"
    else
      if [ "$rc" -eq 0 ]; then
        fail "kernel overlayfs unexpectedly mounted 501 lower Layers"
      fi
      note "kernel overlayfs refused 501 lower Layers as expected (rc=$rc): $(printf '%s' "$kout" | head -1)"
    fi
  done
  note "recorded limit: kernel overlayfs OVL_MAX_STACK is 500 lower Layers here; fuse-overlayfs handled 1100 Layers"

  # Absolute lowerdir paths hit the single-page mount option limit sooner.
  local abs_lowers="" tag
  for i in $(seq 149 -1 0); do
    printf -v tag "L%03d" "$i"
    abs_lowers+="${abs_lowers:+:}$lim/$tag"
  done
  rm -rf "$lim/abs-up" "$lim/abs-wk" "$lim/abs-view"
  mkdir -p "$lim/abs-up" "$lim/abs-wk" "$lim/abs-view"
  local abs_rc=0
  set +e
  p unshare sh -c "mount -t overlay overlay -o userxattr,lowerdir=$abs_lowers,upperdir=$lim/abs-up,workdir=$lim/abs-wk $lim/abs-view 2>&1 && umount $lim/abs-view" >/dev/null 2>&1
  abs_rc=$?
  set -e
  note "kernel overlayfs with 150 absolute-length lowerdir entries (option string $(( ${#abs_lowers} + 9 )) bytes): rc=$abs_rc"
  rm -rf "$lim"
}

performance() {
  say "Performance measurements on a 20,000-file Layer"

  local perf="$WORK/perf"
  mkdir -p "$perf"
  local t0 t1 dt
  t0=$(now_ns)
  py gen-tree "$perf/base" 200 100 >/dev/null
  t1=$(now_ns)
  note "created 20,000 files in 200 directories in $(elapsed_ms "$t0" "$t1") ms ($(du -sh "$perf/base" | awk '{print $1}') on disk)"

  local view="$perf/view"
  t0=$(now_ns)
  fuse_mount "$perf/base" "$perf/upper" "$perf/work" "$view"
  t1=$(now_ns)
  note "fuse-overlayfs mount startup: $(elapsed_ms "$t0" "$t1") ms"

  local name="${RUN_ID}-perf"
  p run -d --name "$name" --label "$LABEL" -v "$view:/sandbox:rw" "$IMAGE" sleep infinity >/dev/null
  wait_running "$name"

  t0=$(now_ns)
  local count
  count="$(p exec "$name" sh -c 'find /sandbox -type f | wc -l')"
  t1=$(now_ns)
  assert_eq "20000" "$(printf '%s' "$count" | tr -d ' ')" "performance file count"
  note "Container walk of 20,000 files: $(elapsed_ms "$t0" "$t1") ms (includes exec overhead)"

  t0=$(now_ns)
  local mutation
  mutation="$(p exec "$name" sh -c '
    set -e
    i=0
    while [ $i -lt 500 ]; do
      d=$(printf "d%03d" $((i / 100)))
      f=$(printf "f%03d.txt" $((i % 100)))
      echo changed >> /sandbox/$d/$f
      i=$((i + 1))
    done
    j=80
    while [ $j -lt 90 ]; do
      rm /sandbox/d000/f0$j.txt
      j=$((j + 1))
    done
    mkdir -p /sandbox/newdir
    k=0
    while [ $k -lt 10 ]; do
      echo new > /sandbox/newdir/new$k.txt
      k=$((k + 1))
    done
    echo mutations-done
  ')" || fail "performance mutation failed"
  t1=$(now_ns)
  assert_contains "$mutation" "mutations-done" "performance mutations"
  note "mutated 500 files, deleted 10 and added 10 in the Container: $(elapsed_ms "$t0" "$t1") ms"

  p rm -f -t 0 "$name" >/dev/null

  t0=$(now_ns)
  local changes="$perf/changes"
  py changes "$perf/upper" --lower "$perf/base" --format lines >"$changes"
  t1=$(now_ns)
  local changed_count
  changed_count="$(wc -l <"$changes")"
  note "changed-path detection on the Overlay upper directory ($changed_count changed paths): $(elapsed_ms "$t0" "$t1") ms"
  assert_change "$changes" "D" "d000/f080.txt"

  t0=$(now_ns)
  local freeze_out
  freeze_out="$(py freeze "$perf/upper" "$perf/checkpoint")"
  t1=$(now_ns)
  note "Checkpoint freeze (duplicate upper directory): $(elapsed_ms "$t0" "$t1") ms — $freeze_out"

  t0=$(now_ns)
  local combined="$perf/combined"
  cp -a "$view" "$combined"
  t1=$(now_ns)
  note "flatten (duplicate the combined view): $(elapsed_ms "$t0" "$t1") ms ($(du -sh "$combined" | awk '{print $1}') on disk)"
  fuse_unmount "$view"

  t0=$(now_ns)
  local diff_out diff_rc=0
  set +e
  diff_out="$(diff -rq "$perf/base" "$combined" 2>&1)"
  diff_rc=$?
  set -e
  t1=$(now_ns)
  if [ "$diff_rc" -eq 0 ]; then
    fail "diff between base and combined view should report differences"
  fi
  note "diff -rq of the 20,000-file base Layer against the flattened result: $(elapsed_ms "$t0" "$t1") ms, $(printf '%s\n' "$diff_out" | wc -l) output lines"
  assert_contains "$diff_out" "f080.txt" "diff reports deleted file"

  rm -rf "$perf"
  note "removed the 20,000-file performance directory to keep disk use small"
}

main() {
  preflight
  build_layers
  worker_overlay
  freeze_checkpoint
  review_view
  parallel_and_reattach
  integration
  flatten_stack
  kernel_alternative
  layer_limits
  performance
  assert_layers_unmodified

  say "All prototype checks passed"
  note "Evidence printed above covers: Layer stack, persistent Overlay upper directory,"
  note "Checkpoint freeze, discarded Review view writes, changed-path detection with"
  note "whiteouts and an opaque directory, two parallel Overlays, re-attachment to a"
  note "fresh Container, Integration as new top Layers, Conflict refusal, flattening,"
  note "the kernel-overlayfs alternative, layer-count limits and performance numbers."

  cleanup
  if [ "$CLEANUP_OK" != 1 ]; then
    fail "cleanup left files behind in $WORK"
  fi
  note "cleanup complete: temporary root removed, Podman storage reset, no containers or images left"
  note "temporary root exists after cleanup: $(if [ -e "$WORK" ]; then echo yes; else echo no; fi)"
}

main "$@"
