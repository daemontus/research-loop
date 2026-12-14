#!/usr/bin/env bash
# Drop privileges to the host uid/gid when provided (so bind-mounted sandbox
# files are host-owned on Linux), then run the long-lived agent.
set -e

mkdir -p /transcripts 2>/dev/null || true

if [ -n "${HOST_UID:-}" ] && [ -n "${HOST_GID:-}" ] && [ -x /usr/bin/setpriv ]; then
  # Only remap the agent user (and recursively chown its home/toolchains) when
  # the host uid/gid actually differ. The image's files are already owned by
  # agent (1000:1000); a recursive chown on overlayfs copies up the whole
  # toolbox (gigabytes), delaying agent startup by many minutes before the
  # first model request.
  cur_uid="$(id -u agent 2>/dev/null || true)"
  cur_gid="$(id -g agent 2>/dev/null || true)"
  if [ "${HOST_UID}" != "${cur_uid}" ] || [ "${HOST_GID}" != "${cur_gid}" ]; then
    groupmod -o -g "${HOST_GID}" agent >/dev/null 2>&1 || true
    usermod -o -u "${HOST_UID}" -g "${HOST_GID}" agent >/dev/null 2>&1 || true
    chown -R agent:agent /home/agent >/dev/null 2>&1 || true
    chown -R agent:agent /opt/rustup /opt/cargo /opt/nvm "${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright}" >/dev/null 2>&1 || true
  fi
  for d in /sandbox /transcripts /agent-run; do
    chown agent:agent "$d" >/dev/null 2>&1 || true
  done
  exec setpriv --reuid=agent --regid=agent --init-groups -- \
    /usr/bin/env HOME=/home/agent node /app/agent/main.mjs
fi

exec node /app/agent/main.mjs
