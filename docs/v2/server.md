# Running the Factory on a Linux server

From an empty machine to a Factory that answers mentions. The commands are for Ubuntu 24.04
or Debian 13; other distributions differ only in how the packages are installed.

Run everything as a normal user, not as root: the Factory's Containers are rootless.

## 1. Packages

```bash
sudo apt-get update && sudo apt-get install -y git podman fuse-overlayfs uidmap slirp4netns
```

Node.js has to be 22.18 or newer; the distribution's own package is often older. Install it
from [nodejs.org](https://nodejs.org) or a version manager. A service started by systemd does
not read your shell profile: `install-service` writes the full path of the `node` that ran it.

## 2. What rootless Podman needs

```bash
grep "^$USER:" /etc/subuid /etc/subgid
```

Two lines with a range of 65536 ids are right. If there are none:

```bash
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER" && podman system migrate
```

Then check that a Container runs at all:

```bash
podman run --rm docker.io/library/debian:stable-slim echo ok
```

The Factory limits each Container to half the memory and all CPUs but one (an Environment can
change that). Podman can only do so when systemd hands those controllers to your user; the
setup check says whether it does. If not:

```bash
sudo mkdir -p /etc/systemd/system/user@.service.d && printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf && sudo systemctl daemon-reload
```

Then log out and in again.

## 3. pat-a-mat

In the checkout:

```bash
npm ci && npm run build
```

```bash
node bin/pat-a-mat.ts install-service
```

```bash
loginctl enable-linger
```

Without the last one the service stops when you log out. Look at it with
`systemctl --user status pat-a-mat` and `journalctl --user -u pat-a-mat -f`.

After an update of the code: `npm ci && npm run build && systemctl --user restart pat-a-mat`.
Sessions survive the restart and carry on where they were. Running
`install-service` again also updates the service file.

## 4. The Dashboard from your own machine

The daemon listens on the server's loopback only. Forward the port instead of opening it:

```bash
ssh -N -L 8787:127.0.0.1:8787 you@server
```

Then open <http://127.0.0.1:8787/>. It asks once for the API token, which is in
`~/.local/share/pat-a-mat/token` on the server.

`--host` (or `PAT_A_MAT_BIND`) binds another address, for example a Tailscale one. The
connection is plain HTTP and the token gives full control: never put it on the internet.

## 5. First run

The setup flow checks the host, adds a Provider and builds the `default` Environment. Its image
has `git` and `gh`. A project in another language needs an Environment with its toolchain. For
Rust, add one under **Environments** with this Dockerfile and the Cache path `/sandbox/target`,
and choose it in the Project:

```dockerfile
FROM docker.io/library/rust:1-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git gh ca-certificates pkg-config \
 && rm -rf /var/lib/apt/lists/*
RUN rustup component add clippy rustfmt
ENV CARGO_HOME=/scratch/cargo
```

`CARGO_HOME` in `/scratch` keeps an Agent's downloaded crates when its idle Container stops. A
Cache path keeps the build output out of the Sandbox, and later Agents start from what accepted
work built.

Then, for GitHub, [`github-setup.md`](github-setup.md): the bot account, its token, the Git
identity and the Project.

## 6. Moving a data directory from another machine

Stop both daemons, copy `~/.local/share/pat-a-mat`, and keep the owner and modes
(`rsync -a`). It holds every Secret in `secrets.json`, so copy it over SSH only. Environments
have to be built again: images stay with Podman, not with the data directory. Sessions that
were still running on macOS cannot be resumed.

## When something is wrong

| What you see | Usual cause |
|---|---|
| Containers fail with `newuidmap` or `/etc/subuid` errors | step 2, then `podman system migrate` |
| `fuse: device not found` | the machine has no `/dev/fuse`: load the `fuse` module, or in a virtual machine or LXC container allow it |
| The service is gone after you log out | `loginctl enable-linger` |
| A Session pauses with "Provider unavailable" | the detail holds the Provider's own words: key, credit or model name. Fix it, then resume |
| A mention does nothing | the **GitHub** page shows when each bot polled last, what it received and why a mention was refused |
