/**
 * The generated service files (ticket 17): the systemd user unit and the
 * launchd agent.
 *
 * The snapshots are the whole text of both files for a fixed spec, so a change
 * to a field is a change to this test. `systemd-analyze verify` runs on a unit
 * generated into a temporary directory (never on anything in the Operator's
 * own service directory) and is skipped with a diagnostic when the tool is not
 * installed. The plist is parsed as a real property list with Python's
 * `plistlib` when `python3` is there, which also proves the XML escaping of
 * paths with `&` and spaces round-trips.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LAUNCHD_LABEL, launchdAgentPath, launchdPlist, xmlEscape } from "../src/service/launchd.ts";
import { BIN_PATH, serviceSpec } from "../src/service/spec.ts";
import { SYSTEMD_UNIT_NAME, systemdUnit, systemdUnitPath } from "../src/service/systemd.ts";
import { homeDirectory, resolveHome } from "../src/daemon/paths.ts";

/** A fixed spec: the snapshot must not depend on where this checkout or Node live. */
const SPEC = {
  home: "/home/operator/.local/share/pat-a-mat",
  node: "/usr/bin/node",
  bin: "/opt/pat-a-mat/bin/pat-a-mat.ts",
  log: "/home/operator/.local/share/pat-a-mat/logs/daemon.log",
  args: ["serve"],
};

/** A spec whose paths hold a space, an ampersand and an apostrophe. */
const AWKWARD = {
  home: "/home/o p/pat&mat's",
  node: "/opt/no de/node",
  bin: "/opt/pat a mat/bin/pat-a-mat.ts",
  log: "/home/o p/pat&mat's/logs/daemon.log",
  args: ["serve"],
};

const EXPECTED_UNIT = [
  "# pat-a-mat.service: the Factory daemon of this machine.",
  "# Written by `pat-a-mat install-service`; re-run it to update this file.",
  "[Unit]",
  "Description=pat-a-mat Factory: one long-running Factory daemon per machine",
  "",
  "[Service]",
  "Type=simple",
  "ExecStart=/usr/bin/node /opt/pat-a-mat/bin/pat-a-mat.ts serve",
  "Environment=PAT_A_MAT_HOME=/home/operator/.local/share/pat-a-mat",
  "Restart=on-failure",
  "RestartSec=5",
  "# The fuse-overlayfs mounts of a Container kept for a running Job must outlive the",
  "# daemon; the next start removes what is left over.",
  "KillMode=process",
  "",
  "[Install]",
  "WantedBy=default.target",
  "",
].join("\n");

const EXPECTED_PLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  "<!-- pat-a-mat: the Factory daemon of this machine. Written by `pat-a-mat install-service`; re-run it to update this file. -->",
  '<plist version="1.0">',
  "<dict>",
  "  <key>Label</key>",
  "  <string>dev.pat-a-mat.daemon</string>",
  "  <key>ProgramArguments</key>",
  "  <array>",
  "    <string>/usr/bin/node</string>",
  "    <string>/opt/pat-a-mat/bin/pat-a-mat.ts</string>",
  "    <string>serve</string>",
  "  </array>",
  "  <key>EnvironmentVariables</key>",
  "  <dict>",
  "    <key>PAT_A_MAT_HOME</key>",
  "    <string>/home/operator/.local/share/pat-a-mat</string>",
  "  </dict>",
  "  <key>RunAtLoad</key>",
  "  <true/>",
  "  <key>KeepAlive</key>",
  "  <dict>",
  "    <key>SuccessfulExit</key>",
  "    <false/>",
  "  </dict>",
  "  <key>StandardOutPath</key>",
  "  <string>/home/operator/.local/share/pat-a-mat/logs/daemon.log</string>",
  "  <key>StandardErrorPath</key>",
  "  <string>/home/operator/.local/share/pat-a-mat/logs/daemon.log</string>",
  "</dict>",
  "</plist>",
  "",
].join("\n");

/** Run a program and answer with its exit code and streams. */
function run(command: string, args: readonly string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(command, [...args], { timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** True when a program is on PATH. */
async function haveProgram(name: string): Promise<boolean> {
  const which = await run("/bin/sh", ["-c", `command -v ${name} >/dev/null 2>&1`]);
  return which.code === 0;
}

test("the systemd unit is exactly the documented text, with the data directory pinned in its environment", () => {
  const unit = systemdUnit(SPEC);
  assert.equal(unit, EXPECTED_UNIT);
  // The three things the unit must carry: the Node binary, the command, the data directory.
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/pat-a-mat\/bin\/pat-a-mat\.ts serve$/m);
  assert.match(unit, /^Environment=PAT_A_MAT_HOME=\/home\/operator\/\.local\/share\/pat-a-mat$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  // Deterministic: the same spec gives the same bytes.
  assert.equal(systemdUnit(SPEC), unit);
});

test("the launchd plist is exactly the documented text", () => {
  const plist = launchdPlist(SPEC);
  assert.equal(plist, EXPECTED_PLIST);
  assert.equal(LAUNCHD_LABEL, "dev.pat-a-mat.daemon");
  assert.match(plist, /<key>Label<\/key>\n {2}<string>dev\.pat-a-mat\.daemon<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\n {2}<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\n {2}<dict>\n {4}<key>SuccessfulExit<\/key>\n {4}<false\/>/);
  assert.equal(launchdPlist(SPEC), plist, "deterministic: the same spec gives the same bytes");
});

test("a path with a space or an ampersand is quoted in the unit and escaped in the plist", () => {
  const unit = systemdUnit(AWKWARD);
  assert.match(
    unit,
    /^ExecStart="\/opt\/no de\/node" "\/opt\/pat a mat\/bin\/pat-a-mat\.ts" serve$/m,
    "systemd splits on whitespace, so a path with a space is quoted",
  );
  assert.match(unit, /^Environment="PAT_A_MAT_HOME=\/home\/o p\/pat&mat's"$/m);

  const plist = launchdPlist(AWKWARD);
  assert.ok(plist.includes("<string>/home/o p/pat&amp;mat&apos;s</string>"), "the plist escapes & and '");
  assert.equal(plist.includes("/home/o p/pat&mat's"), false, "the raw text is not in the XML");
  assert.equal(xmlEscape("a<b>&\"c\"'d'"), "a&lt;b&gt;&amp;&quot;c&quot;&apos;d&apos;");
});

test("the plist is a well-formed property list: python3's plistlib reads it back to the exact paths", async (t) => {
  if (!(await haveProgram("python3"))) {
    t.diagnostic("python3 is not installed: the plist was checked by the snapshot only");
    t.skip("python3 is not available to parse the plist");
    return;
  }
  for (const spec of [SPEC, AWKWARD]) {
    const plist = launchdPlist(spec);
    const program = [
      "import json, plistlib, sys",
      "data = plistlib.loads(sys.stdin.buffer.read())",
      "print(json.dumps(data))",
    ].join("\n");
    const result = await run("python3", ["-c", program], plist);
    assert.equal(result.code, 0, `plistlib refused the plist: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout) as {
      Label: string;
      ProgramArguments: string[];
      EnvironmentVariables: Record<string, string>;
      RunAtLoad: boolean;
      KeepAlive: { SuccessfulExit: boolean };
      StandardOutPath: string;
      StandardErrorPath: string;
    };
    assert.equal(parsed.Label, LAUNCHD_LABEL);
    assert.deepEqual(parsed.ProgramArguments, [spec.node, spec.bin, "serve"]);
    assert.deepEqual(parsed.EnvironmentVariables, { PAT_A_MAT_HOME: spec.home });
    assert.equal(parsed.RunAtLoad, true);
    assert.deepEqual(parsed.KeepAlive, { SuccessfulExit: false });
    assert.equal(parsed.StandardOutPath, spec.log);
    assert.equal(parsed.StandardErrorPath, spec.log);
  }
});

test("systemd-analyze verify accepts a generated unit (in a temporary directory)", async (t) => {
  if (!(await haveProgram("systemd-analyze"))) {
    t.diagnostic("systemd-analyze is not installed: the unit was checked by the snapshot only");
    t.skip("systemd-analyze is not available");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-unit-verify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The real Node binary and the real command, so `verify` can check that the
  // executable of ExecStart exists — the one thing it really validates.
  const spec = serviceSpec({ home: path.join(dir, "home"), node: process.execPath, bin: BIN_PATH });
  const file = path.join(dir, SYSTEMD_UNIT_NAME);
  fs.writeFileSync(file, systemdUnit(spec), "utf8");
  const result = await run("systemd-analyze", ["verify", file]);
  t.diagnostic(`systemd-analyze verify: exit ${result.code}, stderr: ${JSON.stringify(result.stderr)}`);
  assert.equal(result.code, 0, `systemd-analyze verify refused the unit:\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.stderr.trim(), "", "systemd-analyze verify had no warning about the unit");
  assert.equal(fs.existsSync(path.join(dir, "home")), false, "verify did not create the data directory");
});

test("the service paths are the documented per-user locations, and PAT_A_MAT_HOME moves the data directory", () => {
  const fakeHome = { HOME: "/home/operator" };
  assert.equal(homeDirectory(fakeHome), "/home/operator");
  assert.equal(systemdUnitPath(fakeHome), "/home/operator/.config/systemd/user/pat-a-mat.service");
  assert.equal(launchdAgentPath(fakeHome), "/home/operator/Library/LaunchAgents/dev.pat-a-mat.daemon.plist");
  assert.equal(
    systemdUnitPath({ HOME: "/home/operator", XDG_CONFIG_HOME: "/home/operator/.config-xdg" }),
    "/home/operator/.config-xdg/systemd/user/pat-a-mat.service",
    "XDG_CONFIG_HOME moves the unit directory, as systemd itself does",
  );

  // The data directory: --home, then PAT_A_MAT_HOME, then XDG_DATA_HOME, then the default.
  assert.equal(
    serviceSpec({ env: { HOME: "/home/operator", PAT_A_MAT_HOME: "/srv/pat-a-mat" } }).home,
    "/srv/pat-a-mat",
  );
  assert.equal(
    serviceSpec({ home: "/from/the/flag", env: { HOME: "/home/operator", PAT_A_MAT_HOME: "/srv/pat-a-mat" } }).home,
    "/from/the/flag",
  );
  assert.equal(
    serviceSpec({ env: { HOME: "/home/operator", XDG_DATA_HOME: "/data" } }).home,
    "/data/pat-a-mat",
  );
  assert.equal(serviceSpec({ env: { HOME: "/home/operator" } }).home, "/home/operator/.local/share/pat-a-mat");
  assert.equal(resolveHome(undefined, { HOME: "/home/operator" }), "/home/operator/.local/share/pat-a-mat");

  // The unit carries the resolved data directory, whichever way it was chosen.
  for (const env of [
    { HOME: "/home/operator", PAT_A_MAT_HOME: "/srv/pat-a-mat" },
    { HOME: "/home/operator" },
  ]) {
    const spec = serviceSpec({ env });
    const unit = systemdUnit(spec);
    assert.ok(unit.includes(`Environment=PAT_A_MAT_HOME=${spec.home}\n`), "the unit pins the data directory");
    const plist = launchdPlist(spec);
    assert.ok(plist.includes(`<string>${spec.home}</string>`), "the plist pins the data directory");
    assert.ok(plist.includes(`<string>${spec.log}</string>`), "and puts the log under it");
    assert.equal(spec.log, path.join(spec.home, "logs", "daemon.log"));
  }
});

test("neither the unit nor the plist carries a credential: only paths", () => {
  const sentinel = "pat_TOKEN-SENTINEL-9f3a2b1c";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-unit-cred-"));
  try {
    const home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true });
    // The daemon's own token file and secrets file, in the data directory the
    // service will serve: neither may end up in the generated text.
    fs.writeFileSync(path.join(home, "token"), `${sentinel}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ "provider/anthropic": sentinel }), { mode: 0o600 });
    const spec = serviceSpec({ home, node: process.execPath, bin: BIN_PATH });
    for (const text of [systemdUnit(spec), launchdPlist(spec)]) {
      assert.equal(text.includes(sentinel), false, "no token or Secret value is in the generated text");
      assert.equal(/token|secret/i.test(text), false, "the generated text does not even mention a token or a secret");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
