/**
 * `pat-a-mat install-service` as the Operator runs it (ticket 17).
 *
 * Every run here points the command at a temporary directory: `--target-dir`
 * for the file, or `XDG_CONFIG_HOME` / `HOME` in the child's environment so
 * that even the *default* path lands in the temp directory. `systemctl` and
 * `launchctl` are recording stubs first on PATH, so the test can prove that
 * the default path calls them and that `--target-dir`, `--print` and
 * `--no-enable` never do. The real `~/.config/systemd/user` and
 * `~/Library/LaunchAgents` are snapshotted before and after and must be
 * unchanged: no test installs or enables a real service unit.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BIN_PATH, currentUid } from "../src/service/spec.ts";
import { SYSTEMD_UNIT_NAME, systemdUnit } from "../src/service/systemd.ts";
import { LAUNCHD_LABEL, LAUNCHD_PLIST_NAME } from "../src/service/launchd.ts";
import { runCli } from "./helpers/cli.ts";
import { assertServiceDirsUnchanged, snapshotServiceDirs } from "./helpers/service-dirs.ts";

/** A temp root with a recording `systemctl` and `launchctl` in `bin/`. */
function stubDir(): { root: string; bin: string; systemctlLog: string; launchctlLog: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-install-service-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const systemctlLog = path.join(root, "systemctl.log");
  const launchctlLog = path.join(root, "launchctl.log");
  const recorder = (log: string): string =>
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 0\n`;
  fs.writeFileSync(path.join(bin, "systemctl"), recorder(systemctlLog), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "launchctl"), recorder(launchctlLog), { mode: 0o755 });
  return { root, bin, systemctlLog, launchctlLog };
}

/** What a recording stub logged, one line per call. */
function calls(log: string): string[] {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

test("install-service --print prints the unit and changes nothing on disk", async (t) => {
  const before = snapshotServiceDirs();
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const home = path.join(stub.root, "data");
  const xdg = path.join(stub.root, "xdg");

  const result = await runCli(["install-service", "--print", "--home", home], {
    env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(result.code, 0, result.stderr);
  // The printed text is exactly the unit file, with the resolved Node, command and data directory.
  assert.equal(
    result.stdout,
    systemdUnit({ home, node: process.execPath, bin: BIN_PATH, log: path.join(home, "logs", "daemon.log"), args: ["serve"] }),
  );
  assert.match(result.stdout, new RegExp(`^ExecStart=${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `, "m"));
  assert.ok(result.stdout.includes(`\nEnvironment=PAT_A_MAT_HOME=${home}\n`), "the data directory is pinned");
  assert.equal(fs.existsSync(xdg), false, "nothing was written to the unit directory");
  assert.equal(fs.existsSync(home), false, "not even the data directory was created");
  assert.deepEqual(calls(stub.systemctlLog), [], "systemctl was not called");
  assertServiceDirsUnchanged(before);
});

test("install-service --target-dir writes the unit there and never calls the service manager", async (t) => {
  const before = snapshotServiceDirs();
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const home = path.join(stub.root, "data");
  const target = path.join(stub.root, "target");
  const xdg = path.join(stub.root, "xdg");

  const result = await runCli(
    ["install-service", "--home", home, "--target-dir", target],
    { env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg } },
  );
  assert.equal(result.code, 0, result.stderr);
  const file = path.join(target, SYSTEMD_UNIT_NAME);
  assert.ok(fs.existsSync(file), "the unit is at <target-dir>/pat-a-mat.service");
  assert.equal(result.stdout.includes(`wrote ${file}`), true, result.stdout);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.includes(`Environment=PAT_A_MAT_HOME=${home}`));
  assert.ok(text.includes(BIN_PATH), "the unit names the pat-a-mat command of this checkout");
  assert.equal(fs.statSync(file).mode & 0o777, 0o644, "the unit is readable, owned by the Operator");
  assert.match(result.stderr, /not enabled/, "the Operator is told it was not enabled");
  assert.deepEqual(calls(stub.systemctlLog), [], "systemctl was not called for a --target-dir write");
  assert.equal(fs.existsSync(path.join(xdg, "systemd")), false, "the unit directory was not touched");
  assertServiceDirsUnchanged(before);

  // Running it again overwrites the same file (idempotent), and the content is identical.
  const again = await runCli(["install-service", "--home", home, "--target-dir", target], {
    env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.deepEqual(fs.readdirSync(target), [SYSTEMD_UNIT_NAME], "no temporary file was left behind");
});

test("the default Linux path writes the unit under $XDG_CONFIG_HOME and enables it with systemctl --user", async (t) => {
  const before = snapshotServiceDirs();
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const home = path.join(stub.root, "data");
  const xdg = path.join(stub.root, "xdg");
  fs.writeFileSync(path.join(stub.bin, "loginctl"), "#!/bin/sh\necho Linger=no\n", { mode: 0o755 });

  const result = await runCli(["install-service", "--home", home, "--platform", "linux"], {
    env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(result.code, 0, result.stderr);
  const file = path.join(xdg, "systemd", "user", SYSTEMD_UNIT_NAME);
  assert.ok(fs.existsSync(file), "the unit is at $XDG_CONFIG_HOME/systemd/user/pat-a-mat.service");
  assert.equal(result.stdout.includes(`wrote ${file}`), true, result.stdout);
  assert.match(result.stdout, /enabled and started pat-a-mat\.service/);
  assert.match(result.stdout, /stops when you log out.*loginctl enable-linger/, "a user without lingering is told");
  assert.deepEqual(
    calls(stub.systemctlLog),
    ["--user daemon-reload", "--user enable --now pat-a-mat.service"],
    "systemctl --user reloads and enables the unit, in that order",
  );
  assert.match(result.stdout, new RegExp(`data directory: ${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(result.stdout, /Dashboard: http:\/\/127\.0\.0\.1:8787/);
  assertServiceDirsUnchanged(before);
});

test("when the service manager cannot be reached the file stays and the two commands are printed", async (t) => {
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  // A systemctl that fails the way it does without a systemd user session.
  fs.writeFileSync(
    path.join(stub.bin, "systemctl"),
    '#!/bin/sh\necho "Failed to connect to bus: No such file or directory" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  const home = path.join(stub.root, "data");
  const xdg = path.join(stub.root, "xdg");

  const result = await runCli(["install-service", "--home", home, "--platform", "linux"], {
    env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(result.code, 0, "the file was written, so the command succeeded");
  const file = path.join(xdg, "systemd", "user", SYSTEMD_UNIT_NAME);
  assert.ok(fs.existsSync(file), "the unit is written even when systemd is unreachable");
  assert.match(result.stderr, /could not be enabled here/);
  assert.match(result.stderr, /systemctl --user daemon-reload/);
  assert.match(result.stderr, /systemctl --user enable --now pat-a-mat\.service/);
  assert.match(result.stderr, /Failed to connect to bus/);
});

test("install-service --no-enable writes the unit and does not call systemctl", async (t) => {
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const home = path.join(stub.root, "data");
  const xdg = path.join(stub.root, "xdg");

  const result = await runCli(["install-service", "--home", home, "--platform", "linux", "--no-enable"], {
    env: { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(xdg, "systemd", "user", SYSTEMD_UNIT_NAME)));
  assert.deepEqual(calls(stub.systemctlLog), [], "systemctl was not called");
  assert.match(result.stderr, /not enabled: --no-enable/);
});

test("--platform darwin writes the launchd agent to ~/Library/LaunchAgents and bootstraps it", async (t) => {
  const before = snapshotServiceDirs();
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const fakeHome = path.join(stub.root, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const dataDir = path.join(stub.root, "data");

  const result = await runCli(["install-service", "--home", dataDir, "--platform", "darwin"], {
    env: { HOME: fakeHome, PATH: `${stub.bin}:${process.env.PATH ?? ""}`, LAUNCHCTL_LOG: stub.launchctlLog },
  });
  assert.equal(result.code, 0, result.stderr);
  const plist = path.join(fakeHome, "Library", "LaunchAgents", LAUNCHD_PLIST_NAME);
  assert.ok(fs.existsSync(plist), "the agent is at ~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist");
  const text = fs.readFileSync(plist, "utf8");
  assert.ok(text.includes(`<string>${LAUNCHD_LABEL}</string>`));
  assert.ok(text.includes(`<key>PAT_A_MAT_HOME</key>\n    <string>${dataDir}</string>`));
  assert.ok(text.includes("<key>RunAtLoad</key>\n  <true/>"));
  assert.equal(
    fs.existsSync(path.join(dataDir, "logs")),
    true,
    "the log directory the agent writes to is created with the plist",
  );
  assert.deepEqual(calls(stub.launchctlLog), [`bootstrap gui/${currentUid()} ${plist}`]);
  assert.match(result.stdout, /enabled and started dev\.pat-a-mat\.daemon/);
  assertServiceDirsUnchanged(before);
});

test("--platform darwin --target-dir writes the plist there and never calls launchctl", async (t) => {
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const fakeHome = path.join(stub.root, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  const dataDir = path.join(stub.root, "data");
  const target = path.join(stub.root, "target");

  const result = await runCli(
    ["install-service", "--home", dataDir, "--platform", "darwin", "--target-dir", target, "--no-enable"],
    { env: { HOME: fakeHome, PATH: `${stub.bin}:${process.env.PATH ?? ""}` } },
  );
  assert.equal(result.code, 0, result.stderr);
  const plist = path.join(target, LAUNCHD_PLIST_NAME);
  assert.ok(fs.existsSync(plist));
  assert.equal(fs.readFileSync(plist, "utf8").includes(dataDir), true);
  assert.deepEqual(calls(stub.launchctlLog), [], "launchctl was not called");
  assert.equal(fs.existsSync(path.join(fakeHome, "Library")), false, "~/Library/LaunchAgents was not touched");
});

test("a wrong command line is exit 2 and nothing is written", async (t) => {
  const stub = stubDir();
  t.after(() => fs.rmSync(stub.root, { recursive: true, force: true }));
  const xdg = path.join(stub.root, "xdg");
  const env = { PATH: `${stub.bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg };

  const unknown = await runCli(["install-service", "--frobnicate"], { env });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option for install-service: --frobnicate/);
  assert.match(unknown.stderr, /Usage: pat-a-mat install-service \[options\]/);

  const platform = await runCli(["install-service", "--platform", "plan9"], { env });
  assert.equal(platform.code, 2);
  assert.match(platform.stderr, /unknown --platform: plan9 \(one of linux, darwin\)/);

  const extra = await runCli(["install-service", "now"], { env });
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /install-service takes no arguments/);

  const missing = await runCli(["install-service", "--target-dir"], { env });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--target-dir needs a value/);

  assert.equal(fs.existsSync(xdg), false, "no unit was written by a refused command line");
  assert.deepEqual(calls(stub.systemctlLog), []);
});

test("install-service --help documents every option and both service managers", async () => {
  const { code, stdout } = await runCli(["install-service", "--help"]);
  assert.equal(code, 0);
  assert.match(stdout, /systemd user unit/);
  assert.match(stdout, /launchd agent/);
  assert.match(stdout, /--target-dir <dir>/);
  assert.match(stdout, /--print/);
  assert.match(stdout, /--no-enable/);
  assert.match(stdout, /--platform <name>/);
  assert.equal(stdout.includes("--token"), false, "no token option");
  assert.equal(stdout.includes("Connection options:"), false, "install-service is a local command: no connection options");
});
