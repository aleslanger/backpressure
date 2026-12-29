# Truthful Notes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent always holds a true picture of the machine: what changed is named, a compaction cannot leave a stale warning behind, a subagent knows before its first command, and an out-of-memory kill is explained.

**Architecture:** The note pipeline stays `sample -> assess -> stabilise -> decide -> modelNote`. Each loop's `Told` record gains the levels it was told, so a later note can say what changed. Two small sets in `register.ts` remember which loops were ever warned and which were compacted since. An out-of-memory kill is an event, not a level: `oom.ts` folds the kernel's counter into a finding that is merged after `stabilise` and held for a fixed time.

**Tech Stack:** TypeScript hooks module for Claude Code mods (`claude-code` API 2.1.353+), tests with `claude-code/testing` run by `claude plugin test .`.

**Spec:** The four fixes approved in the session of 2026-12-28, restated here.

1. **Stale pressure after a compaction.** Observed: a warning at 00:04, "back to normal" at 07:51, a compaction at 11:18 whose summary kept "disk 93%" as a standing rule. A loop that was ever warned is told the current state once after each compaction, even when the machine is normal.
2. **Partial recovery is not stated.** Observed: "cpu + disk" at 00:07, then "disk" at 00:09 with no word on CPU. A note after the first one marks each resource as new, worse, eased, unchanged, or back to normal.
3. **A subagent learns after its first command.** The note rides on a tool result. A new agent gets the current pressure in its task prompt and is not told again by its first tool result.
4. **Out-of-memory kills are invisible.** Memory is sampled every 5 s; a spike that ends in a kill fits between two samples. Linux counts kills in `/proc/vmstat` (`oom_kill`). A rise is told as critical for 2 minutes, with advice not to rerun the killed command unchanged, and reaches the agent with the very tool result that came back killed.

## Global Constraints

- Code, identifiers and comments in English; comments say why, in the surrounding files' voice.
- No new user options, no new dependencies, no change to `types/index.d.ts`.
- Pure logic lives in its own module with pure tests (`hooks/pure.test.ts`); hook behaviour is tested through the engine (`hooks/engine.test.ts`).
- A hook failure must never change a tool call's or a spawn's outcome: keep the `.catch(... logFailure ... next(e))` pattern.
- The first note a loop gets keeps today's text exactly (`- <text> [<level>]`), so nothing changes for a loop told once.
- Out-of-memory detection is Linux and WSL only; macOS and Windows read nothing new.
- Test first: every test is watched failing before its code is written.
- Gates: `make check` and `tsc` against the API types both pass.
- No commit, push, version bump or release: the user decides those.

## Review Focus

- A reading of the kill counter that is lower than the stored one (a slow read landing after a newer one) must not count a kill twice. Test in Task 4.
- A kernel whose `/proc/vmstat` has no `oom_kill` line: reported once as an unavailable sensor, no finding, no crash. Test in Task 4.
- Kills that happened before the session started are not reported. Test in Task 4.
- A spawn before the first sample exists, and a spawn on a calm machine, leave the prompt untouched. Test in Task 3.
- A subagent briefed at spawn and later compacted is told again like any warned loop. Test in Task 3.
- A reminder (unchanged critical state) marks every line unchanged. Test in Task 1.

---

### Task 1: Notes say what changed

**Files:**
- Modify: `hooks/assess.ts`, `hooks/notify.ts`, `hooks/register.ts`
- Test: `hooks/pure.test.ts`, `hooks/engine.test.ts`

**Interfaces:**
- Produces: `export type ToldLevels = ReadonlyMap<string, Level>` and `export const pressureLevels = (a: Assessment): ToldLevels` (non-ok resources and their levels) in `assess.ts`.
- Produces: `export const modelNote = (a: Assessment, previous?: ToldLevels): string`. Without `previous` the text is today's. With it, each line's tag is `[<level>, new]`, `[<level>, was <old level>]` or `[<level>, unchanged]`, and each resource in `previous` that is no longer under pressure gets `- <its current text, or its resource key> [back to normal; its earlier constraint no longer applies]` after the pressure lines.
- Produces: `Told` in `notify.ts` gains `levels: ToldLevels`; `decide`'s `current` carries it.

- [ ] **Step 1:** Pure tests: `'a first note carries no change marks'`, `'a later note marks what is new, worse, eased and unchanged'`, `'a resource that recovered while another stays is named as back to normal'`, `'a reminder marks every line unchanged'`, `'pressureLevels lists only resources under pressure'`.
- [ ] **Step 2:** Engine test `'a resource that recovers while another stays under pressure is named as back to normal'`: full disk, then a run queue of 40, then 2; the three notes hold `[crit]`, then `[crit, unchanged]` with `cpu load … new`, then `cpu load … [back to normal`.
- [ ] **Step 3:** Run `claude plugin test .`; the new tests fail.
- [ ] **Step 4:** Implement; `noteFor` passes `prev?.levels` to `modelNote`.
- [ ] **Step 5:** Run `claude plugin test .`; all pass.

### Task 2: A compaction cannot leave a stale warning

**Files:**
- Modify: `hooks/notify.ts`, `hooks/register.ts`
- Test: `hooks/pure.test.ts`, `hooks/engine.test.ts`

**Interfaces:**
- Consumes: `Told`, `decide` from Task 1.
- Produces: `decide(prev, current, now, remindMs, isStale = false)`: a calm machine is told to a new loop when `isStale`.
- Produces: in `register.ts`, `Monitor.warned: Set<string>` (loops sent a pressure note in this conversation) and `Monitor.stale: Set<string>` (warned loops compacted since their last note); `/clear` and a finished subagent drop the loop from both.

- [ ] **Step 1:** Pure test `'after a compaction a warned loop is told the state even when calm'`: `decide(undefined, ok, 0, REMIND, true)` equals `{ send: true, told: undefined }`.
- [ ] **Step 2:** Engine tests `'after a compaction a loop that was warned hears that the machine is back to normal, each time'` and `'a loop that was never warned hears nothing after a compaction'`.
- [ ] **Step 3:** Run; fail. **Step 4:** Implement. **Step 5:** Run; pass.

### Task 3: A subagent knows before its first command

**Files:**
- Modify: `hooks/register.ts`
- Test: `hooks/engine.test.ts`

**Interfaces:**
- Consumes: `modelNote`, `pressureLevels`, `Monitor.warned` from Tasks 1 and 2.
- Produces: an `agent.spawn` hook. Under pressure, and unless `e.resume` is set (a resumed run's prompt cannot be changed), it calls `next({ ...e, prompt: e.prompt + '\n\n' + note })` and records the started `agentId` as told and warned.

- [ ] **Step 1:** Engine tests `'a subagent started under pressure has the note in its task and is not told again by its first tool result'`, `'a subagent started on a calm machine, or before the first sample, gets its task as written'`, `'a subagent briefed at its start is told again after its compaction'`.
- [ ] **Step 2:** Run; fail. **Step 3:** Implement. **Step 4:** Run; pass.

### Task 4: An out-of-memory kill is told

**Files:**
- Create: `hooks/oom.ts`
- Modify: `hooks/parse.ts`, `hooks/assess.ts`, `hooks/sample-common.ts`, `hooks/sample-linux.ts`, `hooks/register.ts`
- Test: `hooks/pure.test.ts`, `hooks/engine.test.ts`

**Interfaces:**
- Produces: `parseOomKills(text: string): number | null` in `parse.ts` (the `oom_kill` line of `/proc/vmstat`).
- Produces: `Sample.oomKills: number | null` (kernel count since boot; null off Linux) and `readOomKills($): Promise<Read<number>>` in `sample-linux.ts`.
- Produces in `oom.ts`: `OOM_HOLD_MS = 120_000`; `type OomWatch = { count: number | null; recent: number; lastAt: number | null }`; `NO_OOM`; `observeOom(prev, count, now): OomWatch` (first reading is a baseline, only a rise counts, a lower reading changes nothing, kills inside the hold add up); `oomFinding(watch, now): Finding | null` (resource `memory:oom`, `crit` inside the hold, `ok` after, null with no counter).
- Produces in `assess.ts`: advice for `memory:oom`, looked up by the full resource key before the prefix.
- Produces in `register.ts`: the finding is merged after `stabilise`; a shared `publish` writes the band and toasts once on a turn to critical; after a Bash call on Linux the counter is read again before the note is built.

- [ ] **Step 1:** Pure tests for `parseOomKills` and for each `observeOom` / `oomFinding` rule above.
- [ ] **Step 2:** Engine tests `'Linux: a command killed for memory comes back with the reason, and the alert passes after two minutes'`, `'Linux: kills from before the session are not reported'`, `'Linux: a kernel without the kill counter is reported once and tells nothing'`, `'Linux: a kill toasts once, whichever of the tool call and the sampler sees it first'`.
- [ ] **Step 3:** Run; fail. **Step 4:** Implement. **Step 5:** Run; pass.

### Task 5: Documentation

**Files:**
- Modify: `README.md`

- [ ] **Step 1:** "What it monitors": a row for out-of-memory kills. "When alerts arrive": agent notes name what changed; a new subagent is told in its task; a compaction retells a warned loop even when normal; a kill reaches the agent with the killed command's result. Development table: `hooks/oom.ts`.

### Task 6: Gates and independent review (Herdr)

- [ ] **Step 1:** `tsc` against the API types: no errors.
- [ ] **Step 2:** `make check` in a sibling Herdr pane: plugin validation, hook tests and runner tests pass.
- [ ] **Step 3:** A second agent in a sibling Herdr pane reviews the working-tree diff against this plan and reports actionable findings only.
- [ ] **Step 4:** Each confirmed finding gets a failing test, then a fix; gates run again.

---

## Changes after the independent review

The review (a second agent in a Herdr pane) found that Task 4 as planned modelled a kill as a level, and three defects followed from that. The design below replaced it; the tests named in Task 4 changed with it.

- **A kill is an event, told once to each loop** (`oomNews(watch, toldCount, killedDuringCommand, now)` in `hooks/oom.ts`; `Monitor.killTold` in `hooks/register.ts`). It is no part of what `decide` compares, so the end of the 2-minute hold sends no "back to normal" and takes no advice back. `oomFinding` now serves the band and the toast only and is null outside the hold.
- **The count is read before and after each foreground Bash command.** A rise between the two goes with that command's result as "while this command ran", however long the command ran and whatever the loop was told before; the reading taken before the command also keeps a kill from being taken for the baseline.
- **Any other recent kill** is told once per run of kills, with the loop's next prompt or tool result inside the hold.
- **A note that restates the state after a compaction** ends its list with "This list is complete: …" (`modelNote(a, previous, isRestated)`), so a warning the summary kept about a resource that has since recovered is dropped.
- **A workflow's agent** has the note added to its task but is not counted as told: a workflow run can keep its prompts from hooks, and then the rewrite is not applied.

Left as they were at that point, and done later (below): a fork did not inherit what its parent was told; a resumed subagent that was warned heard no recovery on a calm machine; who was warned was not kept across a restart.

## The deferred minors, done afterwards

The nine minors the review left deferred were implemented in a second pass, test first.

- **One record per loop** (`hooks/heard.ts`): `Heard = { told, killCount, isWarned, isStale }` replaces the four per-loop collections of `Monitor`. `remember` drops an entry with nothing left to remember and caps the map at `MAX_LOOPS` (200): the oldest other loop gives way, never the main loop.
- **The record is kept with the conversation** (`hooks/kept.ts`, key `heard` in `types/index.d.ts`): written to `$.state` with `{ lasts: 'transcript' }` whenever it changes, tagged with the session id, read back lazily after `session.start`, after `session.end` with reason `resume`, and after a `session.load` that rewinds. `/clear` keeps the other loops and drops the main one. Kill counts are not kept. A stored value is parsed defensively: it comes from the transcript file.
- **A note counts as told only where it arrives** (`tell()` in `hooks/register.ts` returns `{ note, undo }`): `prompt.submit` takes the record back when the prompt was dropped or entered without the note; `tool.call` adds nothing to a call another plugin made (`reachesModel` in `hooks/notify.ts`).
- **A remote agent is not briefed**: an Agent call with `isolation: 'remote'` is remembered by its tool-use id, and the `agent.spawn` that carries the id passes unchanged.
- **The kill hold counts from the reading before the kill** (`OomWatch.readAt`), so "in the last 2 minutes" holds at any `intervalSeconds`.
- **A recovered resource** says only `[back to normal]` when a resource still under pressure gives the same advice.
- **Tests added for what had none**: a clock that fails on demand (`failingClock`, with `fakeMachine` in place of `mock.clock`) makes the mod's own work fail in `agent.spawn` and around a command; a pending retell does not outlive a `/clear`.

A second review of this pass led to four corrections:

- **Agents that a plugin spawned are told like any other** (`reachesModel(origin, agentId)`): their calls bear the plugin's name but no `pluginId`; only a plugin's own `$` call bears both.
- **A forked session takes over its parent's record**: at `session.start` the record is taken whatever id it bears; the id decides only after a change of conversation within the process.
- **A loop that gives way past the cap** is the one that heard something longest ago. Its id is remembered, so it is told the current state next, calm or not.
- **A failed write of the record is tried again**, and a remote agent started by a plugin's own call is not briefed.

Seen in a real headless session (2.1.358) with a throwaway probe mod, not with this one: `--resume` keeps the session id and brings the value back before `session.start`; `--fork-session` brings it under a new id; the three call origins above. Not exercised at all: the `session.load` hook (rewind) and a resume within a running process.

The two findings first left open are done as well: a forked subagent starts with what its parent has heard, and its task carries only what changed since; a finished subagent that was warned is marked stale, so once resumed it hears the current state, calm or not.
