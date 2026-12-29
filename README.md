# Backpressure for Claude Code

Backpressure shows CPU, memory and disk usage in Claude Code. When several agents share a machine, each gets a warning about the resources under pressure and suggestions for reducing demand.

**New in 0.5.0** — Notes stay true to the machine's state. Each says what changed since the agent was last told, a new subagent reads the pressure with its task, and on Linux and WSL a command killed for lack of memory comes back with the reason. What each agent was told survives `--resume` and a plugin reload. See [When alerts arrive](#when-alerts-arrive). Since 0.3.0, Linux and WSL users can also [queue tests and builds](#queue-heavy-commands) across sessions; the default installation continues to monitor and warn without blocking commands.

![Backpressure resource row with coloured CPU, RAM and disk meters](docs/band.png)

```text
backpressure: this machine is under resource pressure (WARN). Other agents share it.
- disk / 93% used (32.6G free) [warn]
Please: avoid large downloads, builds, caches and docker images; do not delete files to free space without asking the user.
```

A coloured row always shows CPU load, memory in use and each watched disk, each with a small meter, and adds I/O or memory stalls, or a recent out-of-memory kill, when they occur. Green is normal, yellow a warning (⚠), red critical (⛔), in the theme's own colours. CPU is load per core, so it can pass 100% when work queues up. On macOS the meter shows how busy the CPUs were over the last second, read from `top`, because macOS load counts every runnable thread and can reach 1000% after boot or wake while the CPUs are only partly busy. Warnings still follow load. In the terminal the row sits under the prompt, directly above your own status line, which stays as it is; in the desktop app, which has no status line, it sits above the prompt. Where the window is too narrow, whole items wrap onto the next line; only when there are no rows left for that do the meters give way to the bare numbers. A toast appears when the overall state becomes critical. Agents are told about resources under pressure, and when one they were warned about has recovered.

## Quick start

Backpressure requires [Claude Code with mod support](https://code.claude.com/docs/en/plugins/mods/overview) (tested with **2.1.341** and **2.1.353**). Install from GitHub at user scope.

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

## Queue heavy commands

Install the optional runner separately in the Linux or WSL distribution where Claude Code runs. It requires Python 3.9+ and Make. If you installed the plugin from GitHub, first check out the matching release.

```sh
git clone --branch v0.5.0 --depth 1 https://github.com/aleslanger/backpressure.git backpressure-0.5.0
cd backpressure-0.5.0
```

From that directory or an existing checkout, install the runner and verify that the shell can find it.

```sh
make install-runner
export PATH="$HOME/.local/bin:$PATH"
bp-run --help
```

Keep `~/.local/bin` on PATH in the shell that launches Claude Code. Switch to your project directory before running a job.

```sh
bp-run go test ./...
bp-run npm test
bp-run docker my-test-image pytest
bp-run compose api-tests
bp-run --status  # requires Docker
```

To require the runner for common heavy commands, enable `protectionMode` in `/plugin configure backpressure@backpressure` and reload the plugin. The hook refuses common unwrapped Bash test, build and container launches and suggests a queued command. It does not rewrite shell input. Reads, edits and Docker inspection remain available. This is a heuristic for simple commands. Scripts, shell expansion, other tools and direct terminal launches can bypass it. Use the runner explicitly in automation.

Use one foreground job per invocation. Local jobs inherit CPU affinity and worker settings for Go, Make, Cargo and OpenMP. For other runners, specify workers explicitly, for example `bp-run npx playwright test --workers=1`. The runner shares two slots per Linux home directory, each with up to two logical CPUs. It reduces this budget on small machines and uses one CPU per job when load or activity reaches 70%. Separate WSL distributions, other users and unrelated containers can still use CPU.

### Docker tests

`bp-run docker IMAGE [COMMAND ...]` starts a disposable container with a CPU quota. For Compose, set a service limit and run `bp-run compose api-tests` from the project directory.

```yaml
services:
  api-tests:
    image: my-test-image
    cpus: 1.0
    command: pytest
```

The runner checks the resolved service limit and refuses missing or excessive limits. Compose reads the same host variables during validation and launch. Worker limits apply inside the container. The runner uses `run --rm --no-deps`. Start required databases separately with their own limits. Use `COMPOSE_FILE` for custom files. Detached jobs, arbitrary Docker flags and entire Compose stacks are outside this interface. A local wrapper around a script that starts Docker cannot enforce quotas on the daemon.

`bp-run --status` queries Docker for CPU and memory, reports restarting containers or three or more restarts, and flags running containers labelled with an idle slot. It never removes existing containers. If a managed container outlives its client, its slot stays reserved for both local and Docker jobs until Docker confirms it has exited.

### Admission and recovery

Before launch and every three seconds while waiting or running, the runner samples Linux CPU activity, one-minute load per CPU and available CPU temperature sensors. At 85% activity or load, 85 °C, or a rise of 20 percentage points within ten seconds to at least 70% activity, new jobs wait. Recovery requires a 30-second cooldown and readings below 60% and 80 °C. An interrupted job also triggers a cooldown. Admission times out after five minutes. Pressure alone never terminates a running job.

### Watch for stalled tests and limit runtime

Both options are off by default. Put runner options before the command. For example, to warn after 60 seconds without progress and stop a test after 15 minutes, allowing 10 seconds for cleanup, run

```sh
bp-run --stall-after 60 --timeout 900 --grace 10 compose api-tests
bp-run --stall-after 60 --timeout 900 --grace 10 go test ./...
```

- `--stall-after SECONDS` watches for sustained use of at least 80% of one CPU without changing output, or at least four identical consecutive nonempty lines on one stream without subsequent progress. Warnings are spaced by at least 60 seconds or the stall interval, whichever is longer. Missing CPU readings reset the CPU streak. Repeated lines can still trigger a warning.
- The watcher forwards stdout and stderr separately through pipes. Use it with noninteractive tests. Programs may change buffering or colours. A quiet build can trigger a warning, and changing log timestamps can hide a loop. The watcher cannot prove that a stream reached EOF.
- `--timeout SECONDS` starts at process launch, excluding queue time. At expiry the runner records a diagnostic and sends SIGTERM to the local process group or the container identified by a unique run label. After `--grace SECONDS` (default 5), it sends SIGKILL to survivors. It checks cleanup and returns 124 on timeout. Ordinary exit codes pass through. A detached process outside the group or an unreachable Docker daemon may require manual cleanup.
- The latest warning or timeout per slot replaces `~/.local/state/backpressure/diagnostic-0.json` or `diagnostic-1.json`. Compare its Unix timestamp with `history.json`. Elapsed time and last observed progress are seconds since launch. CPU can be unavailable. No raw output, arguments or environment values are saved.

The latest five minutes of samples (up to 500 records) stay in `~/.local/state/backpressure/history.json` until the next run. No command lines are recorded. WSL may expose no temperature sensor. These thresholds are scheduling defaults and cannot guarantee thermal safety. The plugin's display and alert thresholds remain independent.

## What it monitors

Backpressure samples local system metrics on Linux, WSL, macOS and Windows. It adds pressure notes to the affected Claude Code session and its subagents. The plugin makes no network requests of its own. Linux stall metrics require readable `/proc/pressure` files. Native Windows sampling requires Windows PowerShell 5.1 (`powershell.exe`). The macOS and Windows samplers have fixture-based tests and have been tested on real macOS and Windows machines.

| Signal | Linux and WSL | macOS | Windows | Default warning / critical |
| --- | --- | --- | --- | --- |
| CPU load per logical CPU | Tasks running or waiting on I/O (`/proc/stat`), averaged over about 15 seconds as load rises and a minute as it falls; the 1-minute load average if `/proc/stat` is unreadable | 1-minute load average | Estimate based on busy CPUs and the processor queue, smoothed over time | ≥ 1.0 / ≥ 2.0 |
| Available memory | `MemAvailable` as a share of RAM | Available RAM estimated from `vm_stat` | Free physical memory as a share of RAM | ≤ 15% / ≤ 7% |
| Kernel memory pressure | — | Kernel-reported pressure level | — | Kernel warning / critical |
| Memory and I/O stalls | Pressure Stall Information (PSI), 10-second averages | — | — | `some` ≥ 20% / `full` ≥ 20% |
| Out-of-memory kills | A rise of `oom_kill` in `/proc/vmstat` (kernel 4.13 or later) | — | — | Any kill is critical for 2 minutes |
| Disk space | `df -kP` for configured paths | `df -kP` for configured paths | Fixed drives reported by PowerShell | ≥ 90% used / ≥ 97% used, or ≥ 90% used with ≤ 2 GiB free |

Paths on the same filesystem are counted once. Available RAM and memory stalls drive memory alerts independently of swap usage. Out-of-memory kills are counted for the whole machine, whichever process was killed, including one that went over the memory limit of its container or cgroup while the machine had memory to spare, and only those that happen while the session runs.

In a container with a CPU quota, load is divided by the host's CPU count rather than the quota, so CPU pressure is understated. Lower `loadPerCpuWarn` and `loadPerCpuCrit` in proportion. For example, divide both by 4 for a 4-CPU quota on a 16-CPU host. Memory readings also describe the host, not the container's memory limit.

## When alerts arrive

- **Sampling** runs once at session start and then every 5 seconds by default. Windows runs PowerShell for each sample, so its minimum interval is 30 seconds. Each Claude Code session runs its own sampler and shares those readings with its subagents.
- **Agent notes** use the latest sample. The main agent can receive a note with your next prompt, and the main agent and subagents can receive one with a tool result. Each receives a note when it first encounters pressure, when a monitored resource changes severity, and when resources return to normal. While the overall state remains critical, reminders are eligible every 10 minutes and arrive on the next prompt or tool result for that agent.
- **Later notes say what changed.** While an agent has been told of pressure that has not fully passed, each line of its next note is marked `new`, `was warn` or `was crit` (its earlier level), or `unchanged`, and a resource that recovered while others stay under pressure gets its own line, so its earlier advice is not kept by mistake:

  ```text
  backpressure: this machine is under resource pressure (CRIT). Other agents share it.
  - disk / 98% used (8.6G free) [crit, unchanged]
  - cpu load 0.1/16 cores [back to normal; its earlier constraint no longer applies]
  Please: avoid large downloads, builds, caches and docker images; do not delete files to free space without asking the user.
  ```

  A recovered line says only `[back to normal]` when another reading still calls for the same care, as when available memory recovers while the memory stall stays high.

- **A new subagent** started while the machine is under pressure has the note added to the end of its task, so it knows before its first command, and it is not told again by its first tool result. A forked subagent starts with its parent's conversation, so its task carries only what has changed since the parent was last told. A resumed subagent is told with its first tool result, and one that was warned earlier is told then even when the machine is back to normal. An agent started by a workflow is also told with its first tool result, and may therefore hear the note twice: a workflow can keep its tasks from being changed, and nothing says when it did. An agent that the Agent tool is asked to run remotely (`isolation: "remote"`) gets no note with its task, because it runs on another machine; one whose own definition sends it there cannot be told apart and is briefed like any other.
- **A note counts as delivered** only where an agent reads it. If another plugin drops your prompt, or lets it in without the note, the main agent is told with its next prompt or tool result instead. A tool call that another plugin makes itself carries no note.
- **An out-of-memory kill** (Linux and WSL) is an event, not a level. The count is read before and after each Bash command that runs in the foreground, so the result of a command during which a process was killed carries the note, however long the command ran, with advice not to rerun it unchanged. Every other agent, and an agent whose command ran in the background, is told once with its next prompt or tool result if that comes within 2 minutes of the kill; the row shows the kill for those 2 minutes. The 2 minutes count from the last reading before the kill was noticed, so "in the last 2 minutes" is never said of an older kill: with `intervalSeconds` above 120, a kill that only the periodic sample finds is not announced, and the result of the killed command is what reports it. No later note takes the advice back, because it concerns the command and not a state of the machine that passes.
- **Recovery** is tracked per resource. Escalations take effect on the first sample. Leaving critical requires consecutive readings below critical, and clearing an alert requires consecutive normal readings, enough of them to reach about 30 seconds after the last high reading and never fewer than three. At the default 5-second interval that is six readings.
- **CPU on Linux and WSL** follows the run queue rather than the 1-minute load average, so a sudden overload shows within about 10 to 15 seconds at twice the CPU count, or about 15 to 20 seconds at one and a half times, instead of about a minute. Load is averaged over about 15 seconds as it rises and a minute as it falls, so bursty work, such as tests run every few seconds, keeps one alert instead of announcing each burst. Recovery after an overload still takes about a minute and a half, a little sooner than before.
- **Missing readings** are logged when detected. If a sensor already had an active alert, the row keeps its last reading and marks it `(stale)`. Recovery requires fresh readings.
- **Compaction** can summarize earlier notes away, or keep a warning and drop the note that ended it. After `/compact` or an automatic compaction, the compacted agent, main or subagent, receives the current state again with its next prompt or tool result. An agent that was warned earlier in the conversation is told then even when the machine is back to normal, and under pressure its note adds that the list is complete, so a warning the summary kept about any other resource is dropped; an agent that never was warned hears nothing on a calm machine.
- **What each agent was told** is kept with the conversation, as a small record in its transcript: the resources and levels each agent was last told, when, and whether it was ever warned. Nothing else is stored. After `claude --resume`, `/resume` or a plugin reload, standing pressure is therefore not announced as new (a reminder that has fallen due while the state is critical still comes), a change since then is marked as one, and an agent that was warned hears that the machine is back to normal. A rewind goes back to the record as it stood at that point. A forked session (`--fork-session`) takes over what its parent was told. Out-of-memory kills are not kept: the kernel's count starts over at boot. Full records are held for at most 200 agents at once; past that the one that heard something longest ago gives way, never the main agent, and is told the current state again with its next tool result, calm or not.

This applies to interactive sessions and `claude -p` runs that load Backpressure, including their subagents.

## Configuration

Every option has a default. Run `claude plugin configure backpressure@backpressure` to inspect the options, or use `/plugin configure backpressure@backpressure` to edit them inside Claude Code. The following command installs from the checkout and sets the disk warning threshold to 85%.

```sh
claude plugin install backpressure --marketplace . --scope user --config diskUsedPercentWarn=85
```

| Option | Default | What it controls |
| --- | --- | --- |
| `protectionMode` | `false` | Require the optional runner for common heavy Bash commands on Linux and WSL. |
| `intervalSeconds` | `5` | Time between samples. Minimum of 2 seconds on Linux, WSL, and macOS, and 30 seconds on Windows. |
| `remindMinutes` | `10` | Minimum time between reminders for an unchanged critical state. Minimum of 1 minute. |
| `diskPaths` | Empty | Space-separated absolute paths or, on Windows, drive letters such as `C: D:`. Empty uses `/ /home /tmp` on Linux and WSL, `/System/Volumes/Data` on macOS, and all fixed drives on Windows. |
| `loadPerCpuWarn`, `loadPerCpuCrit` | `1.0`, `2.0` | CPU load per logical CPU at or above the threshold. |
| `memAvailablePercentWarn`, `memAvailablePercentCrit` | `15`, `7` | Available memory percentage at or below the threshold. |
| `psiWarn`, `psiCrit` | `20`, `20` | Linux stall percentages at or above the thresholds, using `some avg10` for warning and `full avg10` for critical. |
| `diskUsedPercentWarn`, `diskUsedPercentCrit` | `90`, `97` | Filesystem usage percentage at or above the threshold. |
| `diskFreeGiBCrit` | `2` | Escalates a filesystem already at warning when its free space reaches this many GiB or less. |

At session start, Backpressure logs configuration corrections. It uses defaults for negative thresholds and reversed warning and critical pairs, applies minimum values to intervals and reminders, and ignores invalid disk paths.

## Update or uninstall

The plugin and runner have separate installation paths. After updating your checkout, run `make install-runner` again to refresh the copy in `~/.local/bin`. To remove the runner, disable `protectionMode`, reload the plugin and remove the installed `~/.local/bin/bp-run` file. Local diagnostics stay in `~/.local/state/backpressure/`.

If you installed from GitHub, run `claude plugin update backpressure@backpressure --scope user` to update or `claude plugin uninstall backpressure@backpressure --scope user` to uninstall.

For a local installation, run these commands from the checkout. On Windows, use Git Bash.

| Action | Script | Make target |
| --- | --- | --- |
| Install | `./install.sh` | `make install` |
| Update | `./install.sh --update` | `make update` |
| Uninstall | `./install.sh --uninstall` | `make uninstall` |

The update fast-forwards the checkout if its branch tracks an upstream, validates and tests the mod, then refreshes the marketplace and the installed plugin. Run `/reload-plugins` to apply the update in an open session. Uninstall removes both the plugin and its marketplace entry.

## Development

See [GitHub releases](https://github.com/aleslanger/backpressure/releases) for version history. When [reporting a problem](https://github.com/aleslanger/backpressure/issues), include your platform, Claude Code version and a minimal reproduction. Remove private project details from logs.

```sh
make check
```

[GitHub Actions](.github/workflows/ci.yml) runs `make check` and the Docker Compose integration test on Ubuntu for every pull request and push to `master`.

`make check` runs `claude plugin validate .` and `claude plugin test .`. On Linux it also runs the Python runner tests with `make test-runner`. For a live integration check with Docker Compose and a locally installed `node:22-alpine` image, run `python3 -B tests/docker_smoke.py`. This starts disposable containers and checks CPU quotas, exit codes and timeout cleanup. The suites cover parsing, thresholds, recovery, configuration, and hook behavior. [Unit tests](hooks/pure.test.ts) · [Engine tests](hooks/engine.test.ts)

| Code | Responsibility |
| --- | --- |
| [Runner](bin/bp-run) and [command guard](hooks/protect.ts) | Queue jobs, apply limits and report stalled tests on Linux and WSL. |
| [Hook registration](hooks/register.ts) | Starts the sampler, updates the Claude Code UI, and delivers notes. |
| [Band](hooks/band.tsx) | Draws the coloured row above the status line (terminal) or the prompt (desktop). |
| [Meter](hooks/meter.ts) | Meters, item widths and wrapping the row into lines. |
| [Sampling](hooks/sample.ts) and [platform defaults](hooks/platform.ts) | Select platform-specific sensors, disk paths, and sampling limits. |
| [Assessment](hooks/assess.ts) and [recovery](hooks/stabilise.ts) | Turn readings into alerts and confirm when a resource has recovered. |
| [Out-of-memory kills](hooks/oom.ts) | Turn a rise of the kernel's kill count into an alert that lasts 2 minutes. |
| [Notifications](hooks/notify.ts) and [configuration](hooks/config.ts) | Decide when an agent is due a note and validate settings. |
| [What agents heard](hooks/heard.ts) and [its kept copy](hooks/kept.ts) | Track what each agent has been told and keep that record with the conversation. |

## License

[MIT](LICENSE)
