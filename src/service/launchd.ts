/**
 * The **launchd agent** of the Factory (ticket 17).
 *
 * `pat-a-mat install-service` writes it to
 * `~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist` — the per-user agent
 * directory, so no root is needed to write it or to load it:
 *
 *   launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/dev.pat-a-mat.daemon.plist
 *
 * `RunAtLoad` starts the daemon when the agent is loaded (and at every login);
 * `KeepAlive` with `SuccessfulExit: false` restarts it when it exits non-zero
 * and leaves it stopped after a clean shutdown — the same rule as systemd's
 * `Restart=on-failure`. Its output goes to `<data dir>/logs/daemon.log`.
 *
 * On macOS the Sandbox data has to live on the Podman machine's disk (see the
 * spec), which is why the data directory is pinned in the plist's environment:
 * the agent serves exactly the data directory the Operator installed it for.
 * No credential is ever part of the plist.
 */
import path from "node:path";

import { homeDirectory } from "../daemon/paths.ts";
import type { ServiceSpec } from "./spec.ts";

/** The launchd label of the Factory's agent. */
export const LAUNCHD_LABEL = "dev.pat-a-mat.daemon";

/** The agent's file name. */
export const LAUNCHD_PLIST_NAME = `${LAUNCHD_LABEL}.plist`;

/** The per-user agent directory: `~/Library/LaunchAgents`. */
export function launchdAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeDirectory(env), "Library", "LaunchAgents");
}

/** The path the plist is written to. */
export function launchdAgentPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(launchdAgentDir(env), LAUNCHD_PLIST_NAME);
}

/** Escape text for an XML text node or attribute value. */
export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function stringEntry(value: string, indent: string): string {
  return `${indent}<string>${xmlEscape(value)}</string>`;
}

/** The text of the agent's plist for one service spec. Deterministic: the same spec gives the same bytes. */
export function launchdPlist(spec: ServiceSpec): string {
  const arguments_ = [spec.node, spec.bin, ...spec.args];
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<!-- pat-a-mat: the Factory daemon of this machine. Written by `pat-a-mat install-service`; re-run it to update this file. -->",
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    stringEntry(LAUNCHD_LABEL, "  "),
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...arguments_.map((argument) => stringEntry(argument, "    ")),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PAT_A_MAT_HOME</key>",
    stringEntry(spec.home, "    "),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    stringEntry(spec.log, "  "),
    "  <key>StandardErrorPath</key>",
    stringEntry(spec.log, "  "),
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

/** The command that loads (and starts) the agent into the Operator's own GUI session. */
export function launchdBootstrapCommand(plistPath: string, uid: number): string {
  return `launchctl bootstrap gui/${uid} ${plistPath}`;
}
