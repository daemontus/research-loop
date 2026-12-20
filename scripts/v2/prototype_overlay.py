#!/usr/bin/env python3
"""Throwaway helpers for the ticket 01 Overlay prototype.

These functions inspect Layer directories that hold overlayfs metadata:
  - whiteouts are character devices with major/minor 0/0;
  - opaque directories carry user.overlay.opaque=y (kernel overlayfs in a user
    namespace) or user.fuseoverlayfs.opaque=y (fuse-overlayfs).

Nothing here is production code; ticket 06 builds the real Sandbox store.
"""

import hashlib
import os
import shutil
import stat
import sys


def _xattrs(path):
    out = {}
    try:
        names = os.listxattr(path, follow_symlinks=False)
    except OSError:
        return out
    for name in names:
        try:
            out[name] = os.getxattr(path, name, follow_symlinks=False)
        except OSError:
            pass
    return out


def _is_whiteout(st):
    return stat.S_ISCHR(st.st_mode) and os.major(st.st_rdev) == 0 and os.minor(st.st_rdev) == 0


def _is_opaque(xa):
    return (
        xa.get("user.overlay.opaque") == b"y"
        or xa.get("user.fuseoverlayfs.opaque") == b"y"
    )


def _type_name(st):
    if stat.S_ISDIR(st.st_mode):
        return "dir"
    if stat.S_ISREG(st.st_mode):
        return "file"
    if stat.S_ISLNK(st.st_mode):
        return "symlink"
    if _is_whiteout(st):
        return "whiteout"
    if stat.S_ISCHR(st.st_mode):
        return "chardev"
    if stat.S_ISBLK(st.st_mode):
        return "blockdev"
    if stat.S_ISFIFO(st.st_mode):
        return "fifo"
    if stat.S_ISSOCK(st.st_mode):
        return "socket"
    return "other"


def cmd_inspect(args):
    if len(args) != 1:
        raise SystemExit("usage: inspect LAYER")
    root = args[0]
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            st = os.lstat(path)
            rel = os.path.relpath(path, root)
            extra = []
            if _is_whiteout(st):
                extra.append("WHITEOUT(0/0)")
            if stat.S_ISDIR(st.st_mode):
                xa = _xattrs(path)
                if xa.get("user.overlay.opaque") == b"y":
                    extra.append("OPAQUE(user.overlay.opaque=y)")
                if xa.get("user.fuseoverlayfs.opaque") == b"y":
                    extra.append("OPAQUE(user.fuseoverlayfs.opaque=y)")
            xa = _xattrs(path)
            for key in sorted(xa):
                if key in ("user.overlay.opaque", "user.fuseoverlayfs.opaque"):
                    continue
                extra.append(f"xattr:{key}={xa[key]!r}")
            line = (
                f"{stat.filemode(st.st_mode)} uid={st.st_uid} gid={st.st_gid} "
                f"size={st.st_size} {rel}"
            )
            if extra:
                line += "  [" + ", ".join(extra) + "]"
            print(line)


def _lookup_lower(lowers, rel):
    """Return lstat result for rel in the topmost lower Layer containing it."""
    for lower in lowers:
        path = os.path.join(lower, rel)
        try:
            return os.lstat(path)
        except FileNotFoundError:
            continue
    return None


def _looks_synthetic_dir(upper_st, lower_st):
    """A parent directory created only to hold changed children.

    overlayfs/fuse-overlayfs durably write the parent directory into the upper
    directory, but its mode/owner are the same as the lower one.  Treat that as
    not-a-change; real directory metadata changes or new directories are
    reported.
    """
    if lower_st is None or not stat.S_ISDIR(lower_st.st_mode):
        return False
    return (
        stat.S_IMODE(upper_st.st_mode) == stat.S_IMODE(lower_st.st_mode)
        and upper_st.st_uid == lower_st.st_uid
        and upper_st.st_gid == lower_st.st_gid
    )


def compute_changes(layer, lowers):
    changes = {}

    def walk(directory, prefix, under_opaque):
        entries = sorted(os.listdir(directory))
        for name in entries:
            path = os.path.join(directory, name)
            rel = os.path.join(prefix, name) if prefix else name
            st = os.lstat(path)
            xa = _xattrs(path)
            parent_opaque = False
            if stat.S_ISCHR(st.st_mode) and name in (".wh..opq", ".wh..wh..opq"):
                parent_xa = _xattrs(directory)
                if _is_opaque(parent_xa):
                    parent_opaque = True
            if name == ".wh..wh..opq" and stat.S_ISREG(st.st_mode):
                # fuse-overlayfs marker for an opaque directory
                continue
            if parent_opaque and name == ".wh..opq":
                # fuse-overlayfs internal whiteout next to its opaque marker
                continue
            if _is_whiteout(st):
                changes[rel] = "D"
                continue
            if stat.S_ISDIR(st.st_mode):
                opaque = _is_opaque(xa)
                if opaque:
                    changes[rel] = "O"
                else:
                    lower_st = None if under_opaque else _lookup_lower(lowers, rel)
                    if lower_st is None:
                        changes[rel] = "A"
                    elif not _looks_synthetic_dir(st, lower_st):
                        changes[rel] = "M"
                walk(path, rel, under_opaque or opaque)
                continue
            lower_st = None if under_opaque else _lookup_lower(lowers, rel)
            if lower_st is None:
                changes[rel] = "A"
            else:
                changes[rel] = "M"

    walk(layer, "", False)
    return changes


def _parse_lowers(args):
    lowers = []
    it = iter(args)
    for arg in it:
        if arg == "--lower":
            value = next(it, "")
            lowers = [p for p in value.split(":") if p]
        else:
            raise SystemExit(f"unknown argument: {arg}")
    return lowers


def cmd_changes(args):
    if not args:
        raise SystemExit("usage: changes LAYER [--lower Ltop:...:Lbottom] [--format lines|summary]")
    layer = args[0]
    rest = args[1:]
    fmt = "summary"
    lowers = []
    i = 0
    while i < len(rest):
        if rest[i] == "--lower":
            lowers = [p for p in rest[i + 1].split(":") if p]
            i += 2
        elif rest[i] == "--format":
            fmt = rest[i + 1]
            i += 2
        else:
            raise SystemExit(f"unknown argument: {rest[i]}")
    changes = compute_changes(layer, lowers)
    if fmt == "lines":
        for rel in sorted(changes):
            print(f"{changes[rel]}\t{rel}")
        return
    labels = {
        "A": "added",
        "M": "modified",
        "D": "deleted (whiteout)",
        "O": "opaque directory",
    }
    for code in ("A", "M", "D", "O"):
        paths = sorted(p for p, c in changes.items() if c == code)
        print(f"{labels[code]} ({len(paths)}):")
        for p in paths:
            print(f"  {p}")
    print(f"total changed paths: {len(changes)}")


def cmd_freeze(args):
    if len(args) != 2:
        raise SystemExit("usage: freeze UPPER CHECKPOINT")
    src, dst = args
    if os.path.lexists(dst):
        raise SystemExit(f"checkpoint path already exists: {dst}")
    counts = {"entries": 0, "whiteouts": 0, "opaque": 0}

    def duplicate(s, d):
        st = os.lstat(s)
        counts["entries"] += 1
        if stat.S_ISDIR(st.st_mode):
            xa = _xattrs(s)
            if _is_opaque(xa):
                counts["opaque"] += 1
            # keep the directory writable while its children are written
            os.mkdir(d, 0o700)
            for name in sorted(os.listdir(s)):
                duplicate(os.path.join(s, name), os.path.join(d, name))
            for key, value in xa.items():
                os.setxattr(d, key, value, follow_symlinks=False)
            os.chmod(d, stat.S_IMODE(st.st_mode))
            os.utime(d, ns=(st.st_atime_ns, st.st_mtime_ns), follow_symlinks=False)
            return
        if stat.S_ISREG(st.st_mode):
            xa = _xattrs(s)
            with open(s, "rb") as srcf, open(d, "xb") as dstf:
                shutil.copyfileobj(srcf, dstf, 1 << 20)
            for key, value in xa.items():
                os.setxattr(d, key, value, follow_symlinks=False)
            os.chmod(d, stat.S_IMODE(st.st_mode))
            os.utime(d, ns=(st.st_atime_ns, st.st_mtime_ns), follow_symlinks=False)
            return
        if stat.S_ISLNK(st.st_mode):
            os.symlink(os.readlink(s), d)
            try:
                for key, value in _xattrs(s).items():
                    os.setxattr(d, key, value, follow_symlinks=False)
            except OSError:
                pass
            os.utime(d, ns=(st.st_atime_ns, st.st_mtime_ns), follow_symlinks=False)
            return
        if _is_whiteout(st):
            counts["whiteouts"] += 1
            try:
                os.mknod(d, stat.S_IFCHR | stat.S_IMODE(st.st_mode), os.makedev(0, 0))
            except OSError as exc:
                raise SystemExit(
                    f"cannot create whiteout node {d}: {exc}. "
                    "This host does not allow unprivileged mknod of character device 0/0."
                )
            for key, value in _xattrs(s).items():
                os.setxattr(d, key, value, follow_symlinks=False)
            os.chmod(d, stat.S_IMODE(st.st_mode))
            os.utime(d, ns=(st.st_atime_ns, st.st_mtime_ns), follow_symlinks=False)
            return
        raise SystemExit(f"unsupported entry type in upper directory: {s} ({_type_name(st)})")

    duplicate(src, dst)
    print(
        f"froze {counts['entries'] - 1} entries into {dst} "
        f"(whiteouts={counts['whiteouts']}, opaque={counts['opaque']})"
    )


def _manifest_lines(root):
    lines = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            st = os.lstat(path)
            kind = _type_name(st)
            digest = "-"
            rdev = "-"
            if kind == "file":
                h = hashlib.sha256()
                with open(path, "rb") as fh:
                    for chunk in iter(lambda: fh.read(1 << 20), b""):
                        h.update(chunk)
                digest = h.hexdigest()
            elif kind == "symlink":
                digest = hashlib.sha256(os.readlink(path).encode()).hexdigest()
            elif _is_whiteout(st):
                rdev = "0/0"
            elif stat.S_ISCHR(st.st_mode) or stat.S_ISBLK(st.st_mode):
                rdev = f"{os.major(st.st_rdev)}/{os.minor(st.st_rdev)}"
            xa = _xattrs(path)
            xa_text = ",".join(
                f"{k}={xa[k].hex()}" for k in sorted(xa)
            )
            lines.append(
                "|".join(
                    [
                        rel,
                        kind,
                        oct(stat.S_IMODE(st.st_mode)),
                        str(st.st_uid),
                        str(st.st_gid),
                        str(st.st_size),
                        digest,
                        rdev,
                        xa_text,
                    ]
                )
            )
    return sorted(lines)


def cmd_manifest(args):
    if len(args) != 1:
        raise SystemExit("usage: manifest LAYER")
    for line in _manifest_lines(args[0]):
        print(line)


def cmd_check_flat(args):
    if len(args) != 1:
        raise SystemExit("usage: check-flat LAYER")
    root = args[0]
    entries = 0
    problems = []
    for dirpath, dirnames, filenames in os.walk(root):
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            entries += 1
            st = os.lstat(path)
            if _is_whiteout(st):
                problems.append(f"whiteout node: {rel}")
            if stat.S_ISCHR(st.st_mode) or stat.S_ISBLK(st.st_mode):
                problems.append(f"device node: {rel}")
            for key in _xattrs(path):
                if key.startswith("user.overlay.") or key.startswith("user.fuseoverlayfs."):
                    problems.append(f"overlay xattr {key} on {rel}")
            if name.startswith(".wh."):
                problems.append(f"whiteout marker name: {rel}")
    print(f"flattened layer contains {entries} entries")
    if problems:
        for problem in problems[:20]:
            print("PROBLEM: " + problem)
        raise SystemExit(f"flattened layer is not clean ({len(problems)} problems)")
    print("flattened layer has no whiteout nodes, no opaque xattrs and no overlay metadata")


def cmd_strip_overlay_meta(args):
    if len(args) != 1:
        raise SystemExit("usage: strip-overlay-meta LAYER")
    root = args[0]
    removed = 0
    for dirpath, dirnames, filenames in os.walk(root):
        for name in list(filenames):
            if name in (".wh..wh..opq",):
                os.unlink(os.path.join(dirpath, name))
                removed += 1
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            for key in list(_xattrs(path)):
                if key.startswith("user.overlay.") or key.startswith("user.fuseoverlayfs."):
                    try:
                        os.removexattr(path, key, follow_symlinks=False)
                        removed += 1
                    except OSError:
                        pass
    print(f"removed {removed} overlay metadata items from {root}")


def cmd_normalize_fuse(args):
    if len(args) != 1:
        raise SystemExit("usage: normalize-fuse LAYER")
    root = args[0]
    converted = 0
    removed = 0
    for dirpath, dirnames, filenames in os.walk(root):
        xa = _xattrs(dirpath)
        if xa.get("user.fuseoverlayfs.opaque") == b"y":
            os.setxattr(dirpath, "user.overlay.opaque", b"y", follow_symlinks=False)
            os.removexattr(dirpath, "user.fuseoverlayfs.opaque", follow_symlinks=False)
            converted += 1
            for name in list(filenames):
                path = os.path.join(dirpath, name)
                if name in (".wh..wh..opq", ".wh..opq"):
                    os.unlink(path)
                    removed += 1
    print(f"normalized {converted} opaque directories from fuse format to kernel format, removed {removed} helper files")


def cmd_gen_tree(args):
    if len(args) != 3:
        raise SystemExit("usage: gen-tree ROOT DIRS FILES")
    root, dirs, files = args[0], int(args[1]), int(args[2])
    count = 0
    for d in range(dirs):
        directory = os.path.join(root, f"d{d:03d}")
        os.makedirs(directory, exist_ok=True)
        for f in range(files):
            with open(os.path.join(directory, f"f{f:03d}.txt"), "w") as fh:
                fh.write(f"file d{d:03d} f{f:03d}\n")
            count += 1
    print(f"generated {count} files in {root}")


COMMANDS = {
    "inspect": cmd_inspect,
    "changes": cmd_changes,
    "freeze": cmd_freeze,
    "manifest": cmd_manifest,
    "check-flat": cmd_check_flat,
    "strip-overlay-meta": cmd_strip_overlay_meta,
    "normalize-fuse": cmd_normalize_fuse,
    "gen-tree": cmd_gen_tree,
}


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print("usage: prototype_overlay.py <" + "|".join(sorted(COMMANDS)) + "> ...", file=sys.stderr)
        sys.exit(2)
    COMMANDS[sys.argv[1]](sys.argv[2:])


if __name__ == "__main__":
    main()
