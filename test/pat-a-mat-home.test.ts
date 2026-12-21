/**
 * `PAT_A_MAT_HOME` is honoured everywhere (ticket 17).
 *
 * One rule resolves the data directory — `--home`, then `PAT_A_MAT_HOME`, then
 * `$XDG_DATA_HOME/pat-a-mat`, then `~/.local/share/pat-a-mat` — and the daemon,
 * the CLI's token lookup, the service unit and the setup state all use it. This
 * test proves it end to end: a daemon started on a temporary data directory
 * writes only inside it, the CLI finds that daemon's token through the same
 * variable, and the generated unit and plist carry the resolved directory.
 * Nothing may appear in the default data directory or the real service
 * directories.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { defaultHome, homeDirectory, resolveHome } from "../src/daemon/paths.ts";
import { launchdPlist } from "../src/service/launchd.ts";
import { serviceSpec } from "../src/service/spec.ts";
import { systemdUnit } from "../src/service/systemd.ts";
import { runCli } from "./helpers/cli.ts";
import { getJson, postJson, startDaemonProcess } from "./helpers/daemon.ts";
import { assertServiceDirsUnchanged, snapshotServiceDirs } from "./helpers/service-dirs.ts";

/** What a directory holds, one level deep: enough to prove nothing was created or changed. */
function listing(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

test("the data directory has one resolution rule, and it reads HOME from the environment it is given", () => {
  const env = { HOME: "/home/operator", PAT_A_MAT_HOME: "/srv/pat-a-mat" };
  assert.equal(resolveHome(undefined, env), "/srv/pat-a-mat", "PAT_A_MAT_HOME wins over the default");
  assert.equal(resolveHome("/from/flag", env), "/from/flag", "--home wins over PAT_A_MAT_HOME");
  assert.equal(resolveHome(undefined, { HOME: "/home/operator", PAT_A_MAT_HOME: "  " }), "/home/operator/.local/share/pat-a-mat");
  assert.equal(resolveHome(undefined, { HOME: "/home/operator", XDG_DATA_HOME: "/data" }), "/data/pat-a-mat");
  assert.equal(resolveHome("relative/dir", env), path.resolve("relative/dir"), "the result is always absolute");
  assert.equal(homeDirectory({ HOME: "/home/operator" }), "/home/operator");
  assert.equal(defaultHome({ HOME: "/home/operator" }), "/home/operator/.local/share/pat-a-mat");
});

test("a daemon started with a temporary PAT_A_MAT_HOME writes only inside it", async (t) => {
  const before = snapshotServiceDirs();
  const defaultDataDir = defaultHome({ HOME: process.env.HOME ?? os.homedir() });
  const defaultDataBefore = listing(defaultDataDir);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-home-audit-"));
  const home = path.join(root, "data");
  const daemon = await startDaemonProcess({ home });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.after(() => daemon.stop());

  // Use the daemon: health, the setup state and a Secret (which writes the
  // owner-only secrets file), and a client command that reads the token.
  assert.equal((await getJson(`${daemon.url}/api/health`, daemon.token)).status, 200);
  assert.equal((await getJson(`${daemon.url}/api/setup`, daemon.token)).status, 200);
  const completed = await postJson(`${daemon.url}/api/setup/complete`, daemon.token, { skipped: true });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const secret = await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "AUDIT_KEY", value: "value-12345678" });
  assert.equal(secret.status, 201, JSON.stringify(secret.body));

  // The CLI finds the same daemon through PAT_A_MAT_HOME alone: the token file is looked up there.
  const ls = await runCli(["ls", "--json"], { env: { PAT_A_MAT_HOME: home, PAT_A_MAT_URL: daemon.url } });
  assert.equal(ls.code, 0, ls.stderr);
  assert.deepEqual(JSON.parse(ls.stdout), { sessions: [] });

  // Everything the daemon wrote is inside the data directory it was given.
  const dataDir = fs.readdirSync(home);
  for (const expected of ["factory.db", "token", "secrets.json", "environments"]) {
    assert.ok(dataDir.includes(expected), `${expected} is in the data directory (${dataDir.join(", ")})`);
  }
  assert.equal(fs.statSync(path.join(home, "token")).mode & 0o777, 0o600, "the token file is owner-only");
  assert.equal(fs.statSync(path.join(home, "secrets.json")).mode & 0o777, 0o600, "the secrets file is owner-only");
  assert.deepEqual(
    fs.readdirSync(root),
    ["data"],
    "nothing was created next to the data directory: the whole data directory is the one the test named",
  );

  // The default data directory of the account and the real service directories are untouched.
  assert.deepEqual(listing(defaultDataDir), defaultDataBefore, "nothing was written to the default data directory");
  assertServiceDirsUnchanged(before);
});

test("the generated unit and plist carry the resolved data directory, wherever it comes from", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-home-unit-"));
  try {
    const fromEnv = path.join(root, "from-env");
    const fromXdg = path.join(root, "from-xdg");
    const fromFlag = path.join(root, "from-flag");

    // PAT_A_MAT_HOME, through the generator and through the command line.
    const spec = serviceSpec({ env: { HOME: root, PAT_A_MAT_HOME: fromEnv } });
    assert.equal(spec.home, fromEnv);
    assert.ok(systemdUnit(spec).includes(`Environment=PAT_A_MAT_HOME=${fromEnv}\n`));
    assert.ok(launchdPlist(spec).includes(`<key>PAT_A_MAT_HOME</key>\n    <string>${fromEnv}</string>`));
    assert.equal(spec.log, path.join(fromEnv, "logs", "daemon.log"), "the log lives under the data directory");

    const printed = await runCli(["install-service", "--print"], {
      env: { PAT_A_MAT_HOME: fromEnv, XDG_CONFIG_HOME: path.join(root, "config") },
    });
    assert.equal(printed.code, 0, printed.stderr);
    assert.ok(printed.stdout.includes(`Environment=PAT_A_MAT_HOME=${fromEnv}\n`));

    const printedPlist = await runCli(["install-service", "--print", "--platform", "darwin"], {
      env: { PAT_A_MAT_HOME: fromEnv },
    });
    assert.equal(printedPlist.code, 0, printedPlist.stderr);
    assert.ok(printedPlist.stdout.includes(`<string>${fromEnv}</string>`));
    assert.ok(printedPlist.stdout.includes(`<string>${path.join(fromEnv, "logs", "daemon.log")}</string>`));

    // --home wins over PAT_A_MAT_HOME.
    const flag = await runCli(["install-service", "--print", "--home", fromFlag], {
      env: { PAT_A_MAT_HOME: fromEnv },
    });
    assert.equal(flag.code, 0, flag.stderr);
    assert.ok(flag.stdout.includes(`Environment=PAT_A_MAT_HOME=${fromFlag}\n`));
    assert.equal(flag.stdout.includes(fromEnv), false, "the variable's value is not in the unit when --home was given");

    // With no PAT_A_MAT_HOME at all the default is written out in full: $XDG_DATA_HOME, else ~/.local/share.
    const xdg = await runCli(["install-service", "--print"], {
      env: { HOME: root, XDG_DATA_HOME: fromXdg },
    });
    assert.equal(xdg.code, 0, xdg.stderr);
    assert.ok(xdg.stdout.includes(`Environment=PAT_A_MAT_HOME=${path.join(fromXdg, "pat-a-mat")}\n`));

    const plain = await runCli(["install-service", "--print"], { env: { HOME: root } });
    assert.equal(plain.code, 0, plain.stderr);
    assert.ok(plain.stdout.includes(`Environment=PAT_A_MAT_HOME=${path.join(root, ".local", "share", "pat-a-mat")}\n`));

    // The daemon's own default agrees with the unit's: same rule, same directory.
    assert.equal(
      resolveHome(undefined, { HOME: root }),
      path.join(root, ".local", "share", "pat-a-mat"),
      "the daemon and the service file resolve the data directory the same way",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
