# Backpressure

**Resource pressure alerts for Claude Code sessions and subagents.**

When several agents share a machine, each can start a build, download, or memory-heavy job without knowing how busy the machine already is. Backpressure monitors CPU load, available memory, disk space, and Linux I/O stalls. When a resource comes under pressure, it tells the agents what is constrained and suggests how to reduce demand. Tool calls continue as usual.

```text
backpressure: this machine is under resource pressure (WARN). Other agents share it.
- disk / 93% used (32.6G free) [warn]
Please: avoid large downloads, builds, caches and docker images; do not delete files to free space without asking the user.
```

Claude Code displays active alerts in the status line and shows a toast when the overall state becomes critical.

## Quick start

Backpressure requires Claude Code with hooks-module support (tested with **2.1.341**). It has samplers for **Linux and WSL**, **macOS**, and **Windows**. Linux stall metrics require readable `/proc/pressure` files. Native Windows sampling requires `powershell.exe` (Windows PowerShell 5.1). The macOS and Windows samplers have parser tests using documented output formats and still need validation on those systems.

Use a GitHub account with read access to clone the repository. The installer sets up Backpressure for the current user.

```sh
git clone git@github.com:aleslanger/backpressure.git
cd backpressure
./install.sh
```

On Windows, run `bash install.sh` from Git Bash. The script validates the mod, registers the checkout as a local marketplace, and installs `backpressure@backpressure` at user scope. New sessions load it automatically. In a running session, use `/reload-plugins`.

### Other ways to load Backpressure

| To | Run |
| --- | --- |
| Try it for one session from the checkout | `claude --plugin-dir .` |
| Install directly from GitHub with repository access | `claude plugin install backpressure --marketplace aleslanger/backpressure --scope user` |

## What it monitors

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
- **Missing readings** are logged when detected. If a sensor already had an active alert, the status line keeps its last reading and marks it as unavailable. Recovery requires fresh readings.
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

Run these commands from the checkout where you installed the mod. On Windows, use Git Bash.

| Action | Script | Make target |
| --- | --- | --- |
| Install | `./install.sh` | `make install` |
| Update | `./install.sh --update` | `make update` |
| Uninstall | `./install.sh --uninstall` | `make uninstall` |

The update fast-forwards the checkout if its branch tracks an upstream, validates and tests the mod, then refreshes the marketplace and the installed plugin. Run `/reload-plugins` to apply the update in an open session. Uninstall removes both the plugin and its marketplace entry.

## Development

```sh
make check
```

`make check` runs `claude plugin validate .` and `claude plugin test .`. The suites cover parsing, thresholds, recovery, configuration, and hook behavior. [Unit tests](hooks/pure.test.ts) · [Engine tests](hooks/engine.test.ts)

| Code | Responsibility |
| --- | --- |
| [Hook registration](hooks/register.ts) | Starts the sampler, updates the Claude Code UI, and delivers notes. |
| [Sampling](hooks/sample.ts) and [platform defaults](hooks/platform.ts) | Select platform-specific sensors, disk paths, and sampling limits. |
| [Assessment](hooks/assess.ts) and [recovery](hooks/stabilise.ts) | Turn readings into alerts and confirm when a resource has recovered. |
| [Notifications](hooks/notify.ts) and [configuration](hooks/config.ts) | Track what each agent has been told and validate settings. |

## License

[MIT](LICENSE)
