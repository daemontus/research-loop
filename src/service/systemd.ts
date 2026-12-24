/**
 * The **systemd user unit** of the Factory (ticket 17).
 *
 * `pat-a-mat install-service` writes it to
 * `$XDG_CONFIG_HOME/systemd/user/pat-a-mat.service` (default
 * `~/.config/systemd/user/pat-a-mat.service`) — the per-user service directory,
 * so no root is needed to write it, enable it or start it:
 *
 *   systemctl --user daemon-reload
 *   systemctl --user enable --now pat-a-mat.service
 *
 * The unit runs the daemon in the foreground (`Type=simple`): systemd is the
 * one that keeps it running, restarts it when it fails and stops it on logout
 * unless the user lingers (`loginctl enable-linger`, `WantedBy=default.target`). `Restart=on-failure` with a 5 s delay means a
 * clean shutdown (`SIGTERM`, exit 0) is not restarted but a crash is.
 *
 * `Environment=PAT_A_MAT_HOME=<data dir>` pins the data directory the service
 * serves, so it does not depend on the environment the user manager happens to
 * have. No credential is ever part of the unit: the API token stays in
 * `<data dir>/token` (mode 0600) and every Secret in `<data dir>/secrets.json`.
 */
import path from "node:path";

import { homeDirectory } from "../daemon/paths.ts";
import type { ServiceSpec } from "./spec.ts";

/** The unit's file name. */
export const SYSTEMD_UNIT_NAME = "pat-a-mat.service";

/** The per-user unit directory: `$XDG_CONFIG_HOME/systemd/user`, default `~/.config/systemd/user`. */
export function systemdUnitDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg !== undefined && xdg.trim() !== "" ? path.resolve(xdg.trim()) : path.join(homeDirectory(env), ".config");
  return path.join(base, "systemd", "user");
}

/** The path the unit is written to. */
export function systemdUnitPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(systemdUnitDir(env), SYSTEMD_UNIT_NAME);
}

/**
 * Quote one word of a systemd command line or assignment: a value with
 * whitespace, a quote or a backslash is wrapped in double quotes, with `\` and
 * `"` escaped, exactly as `systemd.syntax(7)` reads it. A plain value is left
 * alone.
 */
export function systemdQuote(value: string): string {
  if (!/[\s"'\\]/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The text of `pat-a-mat.service` for one service spec. Deterministic: the same spec gives the same bytes. */
export function systemdUnit(spec: ServiceSpec): string {
  const execStart = [spec.node, spec.bin, ...spec.args].map(systemdQuote).join(" ");
  return [
    "# pat-a-mat.service: the Factory daemon of this machine.",
    "# Written by `pat-a-mat install-service`; re-run it to update this file.",
    "[Unit]",
    "Description=pat-a-mat Factory: one long-running Factory daemon per machine",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    `Environment=${systemdQuote(`PAT_A_MAT_HOME=${spec.home}`)}`,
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
}

/** The two commands that reload systemd's user manager and enable the unit. */
export const SYSTEMD_ENABLE_COMMANDS: readonly string[] = [
  "systemctl --user daemon-reload",
  `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`,
];
