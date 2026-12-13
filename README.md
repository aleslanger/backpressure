# Backpressure: a Claude Code CLI mod

**A mod for the Claude Code CLI: resource pressure alerts for its sessions and subagents.**

When several agents share a machine, each can start a build, download, or memory-heavy job without knowing how busy the machine already is. Backpressure monitors CPU load, available memory, disk space, and Linux I/O stalls. When a resource comes under pressure, it tells the agents what is constrained and suggests how to reduce demand. Tool calls continue as usual.

![Backpressure resource row with coloured CPU, RAM and disk meters](docs/band.png)

```text
backpressure: this machine is under resource pressure (WARN). Other agents share it.
- disk / 93% used (32.6G free) [warn]
Please: avoid large downloads, builds, caches and docker images; do not delete files to free space without asking the user.
```

A coloured row always shows CPU load, memory in use and each watched disk, each with a small meter, and adds I/O or memory stalls when they occur. Green is normal, yellow a warning (⚠), red critical (⛔), in the theme's own colours. CPU is load per core, so it can pass 100% when work queues up. On macOS the meter shows how busy the CPUs were over the last second, read from `top`, because macOS load counts every runnable thread and can reach 1000% after boot or wake while the CPUs are only partly busy. Warnings still follow load. In the terminal the row sits under the prompt, directly above your own status line, which stays as it is; in the desktop app, which has no status line, it sits above the prompt. Where the window is too narrow, whole items wrap onto the next line; only when there are no rows left for that do the meters give way to the bare numbers. A toast appears when the overall state becomes critical. Agents are told only about resources under pressure.

## Quick start

Backpressure requires [Claude Code with mod support](https://code.claude.com/docs/en/plugins/mods/overview) (tested with **2.1.341**). Install from GitHub at user scope.

```sh
claude plugin install backpressure --marketplace aleslanger/backpressure --scope user
```

New sessions load it automatically. In a running session, use `/reload-plugins`.

### Install from a local checkout

```sh
git clone https://github.com/aleslanger/backpressure.git
cd backpressure
./install.sh
```

On Windows, run `bash install.sh` from Git Bash. The script validates the mod and installs `backpressure@backpressure` from the local marketplace at user scope. To try the checkout for one session, run `claude --plugin-dir .` from the repository root.

## What it monitors

Backpressure samples local system metrics on Linux, WSL, macOS and Windows. It adds pressure notes to the affected Claude Code session and its subagents. The plugin makes no network requests of its own. Linux stall metrics require readable `/proc/pressure` files. Native Windows sampling requires Windows PowerShell 5.1 (`powershell.exe`). The macOS and Windows samplers have fixture-based tests and have been tested on real macOS and Windows machines.

| Signal | Linux and WSL | macOS | Windows | Default warning / critical |
| --- | --- | --- | --- | --- |
| CPU load per logical CPU | 1-minute load average | 1-minute load average | Estimate based on busy CPUs and the processor queue, smoothed over time | ≥ 1.0 / ≥ 2.0 |
| Available memory | `MemAvailable` as a share of RAM | Available RAM estimated from `vm_stat` | Free physical memory as a share of RAM | ≤ 15% / ≤ 7% |
| Kernel memory pressure | — | Kernel-reported pressure level | — | Kernel warning / critical |
| Memory and I/O stalls | Pressure Stall Information (PSI), 10-second averages | — | — | `some` ≥ 20% / `full` ≥ 20% |
| Disk space | `df -kP` for configured paths | `df -kP` for configured paths | Fixed drives reported by PowerShell | ≥ 90% used / ≥ 97% used, or ≥ 90% used with ≤ 2 GiB free |

Paths on the same filesystem are counted once. Available RAM and memory stalls drive memory alerts independently of swap usage.

In a container with a CPU quota, load is divided by the host's CPU count rather than the quota, so CPU pressure is understated. Lower `loadPerCpuWarn` and `loadPerCpuCrit` in proportion. For example, divide both by 4 for a 4-CPU quota on a 16-CPU host. Memory readings also describe the host, not the container's memory limit.

## When alerts arrive

- **Sampling** runs once at session start and then every 15 seconds by default. Windows runs PowerShell for each sample, so its minimum interval is 30 seconds. Each Claude Code session runs its own sampler and shares those readings with its subagents.
- **Agent notes** use the latest sample. The main agent can receive a note with your next prompt, and the main agent and subagents can receive one with a tool result. Each receives a note when it first encounters pressure, when a monitored resource changes severity, and when resources return to normal. While the overall state remains critical, reminders are eligible every 10 minutes and arrive on the next prompt or tool result for that agent.
- **Recovery** is tracked per resource. Escalations take effect on the first sample. Leaving critical requires three consecutive readings below critical, and clearing an alert requires three consecutive normal readings. At the default 15-second interval, three readings span about 30 seconds from the first to the third.
- **Missing readings** are logged when detected. If a sensor already had an active alert, the row keeps its last reading and marks it `(stale)`. Recovery requires fresh readings.
- **Compaction** can summarize earlier notes away. After `/compact` or an automatic compaction, the compacted agent, main or subagent, receives the current state again with its next prompt or tool result.

This applies to interactive sessions and `claude -p` runs that load Backpressure, including their subagents.

## Configuration

Every option has a default. Run `claude plugin configure backpressure@backpressure` to inspect the options, or use `/plugin configure backpressure@backpressure` to edit them inside Claude Code. The following command installs from the checkout and sets the disk warning threshold to 85%.

```sh
claude plugin install backpressure --marketplace . --scope user --config diskUsedPercentWarn=85
```

| Option | Default | What it controls |
| --- | --- | --- |
| `intervalSeconds` | `15` | Time between samples. Minimum of 2 seconds on Linux, WSL, and macOS, and 30 seconds on Windows. |
| `remindMinutes` | `10` | Minimum time between reminders for an unchanged critical state. Minimum of 1 minute. |
| `diskPaths` | Empty | Space-separated absolute paths or, on Windows, drive letters such as `C: D:`. Empty uses `/ /home /tmp` on Linux and WSL, `/System/Volumes/Data` on macOS, and all fixed drives on Windows. |
| `loadPerCpuWarn`, `loadPerCpuCrit` | `1.0`, `2.0` | CPU load per logical CPU at or above the threshold. |
| `memAvailablePercentWarn`, `memAvailablePercentCrit` | `15`, `7` | Available memory percentage at or below the threshold. |
| `psiWarn`, `psiCrit` | `20`, `20` | Linux stall percentages at or above the thresholds, using `some avg10` for warning and `full avg10` for critical. |
| `diskUsedPercentWarn`, `diskUsedPercentCrit` | `90`, `97` | Filesystem usage percentage at or above the threshold. |
| `diskFreeGiBCrit` | `2` | Escalates a filesystem already at warning when its free space reaches this many GiB or less. |

At session start, Backpressure logs configuration corrections. It uses defaults for negative thresholds and reversed warning and critical pairs, applies minimum values to intervals and reminders, and ignores invalid disk paths.

## Update or uninstall

If you installed from GitHub, run `claude plugin update backpressure@backpressure --scope user` to update or `claude plugin uninstall backpressure@backpressure --scope user` to uninstall.

For a local installation, run these commands from the checkout. On Windows, use Git Bash.

| Action | Script | Make target |
| --- | --- | --- |
| Install | `./install.sh` | `make install` |
| Update | `./install.sh --update` | `make update` |
| Uninstall | `./install.sh --uninstall` | `make uninstall` |

The update fast-forwards the checkout if its branch tracks an upstream, validates and tests the mod, then refreshes the marketplace and the installed plugin. Run `/reload-plugins` to apply the update in an open session. Uninstall removes both the plugin and its marketplace entry.

## Development

See [Contributing](CONTRIBUTING.md) for what to include in a bug report or pull request. See the [changelog](CHANGELOG.md) for version history.

```sh
make check
```

`make check` runs `claude plugin validate .` and `claude plugin test .`. The suites cover parsing, thresholds, recovery, configuration, and hook behavior. [Unit tests](hooks/pure.test.ts) · [Engine tests](hooks/engine.test.ts)

| Code | Responsibility |
| --- | --- |
| [Hook registration](hooks/register.ts) | Starts the sampler, updates the Claude Code UI, and delivers notes. |
| [Band](hooks/band.tsx) | Draws the coloured row above the status line (terminal) or the prompt (desktop). |
| [Meter](hooks/meter.ts) | Meters, item widths and wrapping the row into lines. |
| [Sampling](hooks/sample.ts) and [platform defaults](hooks/platform.ts) | Select platform-specific sensors, disk paths, and sampling limits. |
| [Assessment](hooks/assess.ts) and [recovery](hooks/stabilise.ts) | Turn readings into alerts and confirm when a resource has recovered. |
| [Notifications](hooks/notify.ts) and [configuration](hooks/config.ts) | Track what each agent has been told and validate settings. |

## License

[MIT](LICENSE)
