# The command system

<!-- toc -->

- [Why it exists](#why-it-exists)
- [Two halves](#two-halves)
- [Properties are declarative specs, not zod](#properties-are-declarative-specs-not-zod)
    - [`coerceProps` is the single validation authority](#coerceprops-is-the-single-validation-authority)
- [The DSL](#the-dsl)
- [The stack](#the-stack)
    - [Confirmation](#confirmation)
    - [`CommandRecord`](#commandrecord)
    - [Every mutating command declares what it may touch](#every-mutating-command-declares-what-it-may-touch)
    - [Undo is opt-in, and rests on content-addressed snapshots](#undo-is-opt-in-and-rests-on-content-addressed-snapshots)
    - [A sidecar keeps what the snapshot cannot](#a-sidecar-keeps-what-the-snapshot-cannot)
    - [Checkpoints group several commands into one undo point](#checkpoints-group-several-commands-into-one-undo-point)
    - [Commit-on-save is the journal's sibling](#commit-on-save-is-the-journals-sibling)
- [The registered commands](#the-registered-commands)
    - [The `window.` namespace](#the-window-namespace)
    - [`origin` — which window asked](#origin--which-window-asked)
    - [The `doc.` namespace](#the-doc-namespace)
    - [Deleting a character, a location or a scene](#deleting-a-character-a-location-or-a-scene)
    - [The `prompt.` namespace](#the-prompt-namespace)
    - [Interactions: the gesture surface](#interactions-the-gesture-surface)
    - [Effects: what a surface does to itself](#effects-what-a-surface-does-to-itself)
    - [Preconditions: asking before acting](#preconditions-asking-before-acting)
- [Reaching the commands](#reaching-the-commands)
    - [From the renderer](#from-the-renderer)
    - [From the palette, or from a command's own dialog](#from-the-palette-or-from-a-commands-own-dialog)
    - [From a right-click](#from-a-right-click)
    - [From DevTools or CDP](#from-devtools-or-cdp)
    - [From the agent](#from-the-agent)
- [The catalog](#the-catalog)
- [Testing](#testing)
- [Follow-ons](#follow-ons)

<!-- tocstop -->

The desktop shell takes every action through a registered command, which is a named,
described, typed shim over a function that already exists. The palette, the menu bar, the
document tree's right-click menus, and an external CDP client all reach the same registry
through the same execution path, and every execution is recorded with the document repo's
git HEAD. The authoring agent deliberately does not reach the registry. Its tools share
the commands' decisions and never the registry itself — see
[From the agent](#from-the-agent).

This document describes what shipped. The implementation plan (including the deviations
from it and the follow-ons deliberately left out) is
[`../plans/archive/INDEX.md#command-system`](../plans/archive/INDEX.md#command-system).
Undo/redo landed later, on top of this. The strategy survey is
[`../history/gitUndoOptions.md`](../history/gitUndoOptions.md), and the plan that carried
out its recommendation is
[`../plans/archive/INDEX.md#command-undo-redo`](../plans/archive/INDEX.md#command-undo-redo).

---

## Why it exists

Before this, every desktop action was a bespoke IPC channel hand-registered in
`apps/desktop/src/main/index.ts` and hand-wired to a React handler: `gate:approve`,
`pipeline:run`, `agent:setMode`. That design provided no discovery (the palette was a
static mockup), no history, no provenance tying an action to the state of the repo when it
ran, and no way to control the app from outside for scripting or debugging.

The command system replaces that with one registry, one execution path, and one catalog.

---

## Two halves

The boundaries lint rule enforces the split.

**`packages/commands` (`@vn/commands`) is the framework.** It holds prop specs, the
registry, the DSL, the execution stack, and the catalog projection. It is domain-agnostic
(it knows nothing about visual novels) and depends only on `types`, `util`, and `git`,
which supplies the `Git` type it uses to read HEAD.

`apps/desktop/src/main/commands/` holds the actual commands. The commands need the
`WorkspaceSession`, and `apps/desktop` is already the sanctioned join point above both the
pipeline and authoring branches. Each definition is a thin wrapper over a session method
that already existed, so registering a command required moving no logic.

The folder is split by what a command works on. Each group's `index.ts` exports an array
of its commands, and `commands/index.ts` spreads the arrays into the registry, so a new
command is registered by adding it to its group's array.

- `story/`: `story.*`, `character.*`, `location.*`, `gate.*`, `bible.*`.
- `assets/`: `asset.*`, `art.*`, `prompt.*`, `upload.*`.
- `pipeline/`: `pipeline.*`, `gengraph.*`, `agent.*`.
- `project/`: `project.*`, `workspace.*`, `skill.*`, `models.*`, `plugin.*`.
- `docs/`: `doc.*` (document tree and file operations).
- `vcs/`: `git.*`.
- `shell/`: the app's own chrome: `app.*`, `window.*`, `view.*`, `notify.*`, `tour.*`,
  `interaction.*`, `report.*`, `command.*`.
- `helpers/`: shared code that registers no commands (`removals.ts`, `syncstate.ts`).
- `catalog/`: build-time projections of the registry into JSON and docs; not commands.
- `host.ts` (the `CommandHost` every group shares) and `tests/` stay at the top level.

`@vn/commands` deliberately mirrors `@vn/authoring`'s `Tool` registry. The two serve
different purposes. A `Tool` is advertised to an LLM and is gated by the agent's
plan/execute mode. A `Command` belongs to the app's own vocabulary and is recorded on a
stack with provenance. They stay separate because their gating rules differ.

---

## Properties are declarative specs, not zod

```ts
export interface Prop<T extends PropValue = PropValue, Req extends boolean = boolean> {
    kind: "string" | "directory" | "secret" | "number" | "boolean" | "enum" | "string[]";
    description: string;
    required: Req;
    default?: T;
    values?: readonly string[]; // enum only
    min?: number; // number only
    max?: number;
    digest?: boolean; // bulk content: recorded as a fingerprint, drawn as a size label
    multiline?: boolean; // free text of more than a line: drawn as a box to write in
    hint?: string; // the hover sentence, where `description` is drawn as a label instead
}
```

A command's props have to serialize into the build-time JSON catalog, coerce the loose
values arriving from the DSL and CDP, and (later) drive a properties panel. One
introspectable spec serves all three uses. A zod schema serves none of the three without a
second hand-rolled walker — the repo is on zod 3, so there is no `z.toJSONSchema`, and
`@vn/authoring` already had to hand-roll `describeToolParams` for the same reason.

Builders cover the kinds `prop.string`, `prop.directory`, `prop.secret`, `prop.number`,
`prop.boolean`, `prop.oneOf`, and `prop.stringList`. Each is overloaded so that passing a
`default` narrows `required` to `false`:

```ts
props: {
  characterId: prop.string('the character to approve'),                 // required
  mock: prop.boolean('dry run: preview only', { default: true }),       // optional
  mode: prop.oneOf(['plan', 'execute'] as const, 'the mode to switch to'),
}
```

`directory` is a string type that marks a field the OS can fill in. It coerces, serializes
and schematizes exactly as `string`, because it is one, and exists only so a form can
offer a folder chooser beside the field. The alternative is a form that draws a Browse
button for any property spelled `path`, which makes a widget depend on spelling.

`secret` is a string that must never be written down. It uses the same mechanism for the
opposite reason: it coerces and schematizes as a string, and `digestProps` replaces its
value with the literal `<secret>`. `digestProps` is the single record-time projection, so
one seam covers `record.props`, the formatted `invocation` and the commit trailer built
from it. Do not reach for `digest` here, which is the near miss: it records
`<sha256:…+len>`, a fingerprint of a live credential and its exact length. `run` still
receives the real value, and nothing downstream of the record ever does.

`multiline` and `hint` control how a prop is drawn and change nothing about its value.
`multiline` marks a string that should be drawn as a box rather than a field, such as a
note or a paragraph of prose; unlike `digest`, the value is still typed, sent and recorded
in full. `hint` exists because a checkbox draws its `description` as its label, which
leaves nowhere for the tooltip every control owes the author. A prop whose label and
explanation are different sentences states both, and `hint` defaults to `description`, so
the ordinary case declares nothing.

`PropsOf<M>` maps the spec to the object `run` receives, and every key is present.
`coerceProps` has already applied the defaults, so optionality belongs to the raw input
rather than to the runtime object. `required` still matters, because the catalog reads it
off the spec to build the JSON-Schema `required` list, but it has no effect at the type
level.

### `coerceProps` is the single validation authority

```ts
coerceProps(specs, raw): { ok: true; value } | { ok: false; errors: string[] }
```

It applies defaults, coerces loose values (`'42'` → `42`, `'true'` → `true`, a bare string
→ a one-element `string[]`), range-checks numbers against `min`/`max`, rejects out-of-set
enum values, and rejects unknown keys. Nothing else validates props. `Agent.dispatch`'s
`safeParse` plays the same role for authoring tools.

---

## The DSL

```
namespace.command(prop1='bleh' prop2=1)
```

`src/dsl.ts` holds a hand-rolled tokenizer and recursive-descent parser. It is small
enough to keep "pure" and exhaustively testable, and its errors carry a column so the
palette can point at the offending character.

```
invocation := path '(' args? ')'
path       := ident ('.' ident)+          // at least two segments
args       := arg ((',' | ws) arg)*       // commas optional, whitespace suffices
arg        := ident '=' value
value      := quoted | number | 'true' | 'false' | array | bareword
```

Two choices are deliberate:

- **Barewords parse as strings**, so `agent.setMode(mode=execute)` reads naturally. `true`
  and `false` are the only exceptions; `coerceProps` handles every other value.
- **Arrays are string-only** (`[a, 'b c']`). Commands take no other kind of list.

`formatCommand(id, props)` is the inverse, used for the history display and the
`invocation` field of every record. A round-trip test pins
`parseCommand(formatCommand(x)) ≡ x`.

A command id matches `/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/`. Each id has at least
two dot-separated segments, and each segment starts with a lowercase letter. A segment may
use camelCase so that ids can mirror the IPC channels they wrap (`agent.setMode`). The
registry throws on a malformed or duplicate id, because each is an authoring bug rather
than a runtime state.

---

## The stack

`CommandStack` is the only execution path, and it orders its steps to match
`Agent.dispatch`:

1.  1. **Resolve** the id in the registry. Reports `unknown command "…"` if the id is
       absent.
2.  2. **Coerce and validate** props. Reports `invalid props for "…": …`, listing every
       error.
3.  3. **Confirm**, if the command asks (see [Confirmation](#confirmation)). If no gate is
       wired into the context, the command refuses rather than assuming consent. Tools
       follow the same rule.
4.  **Capture git state** — `gitHead` and `gitDirty`.
5.  5. Run, then record.

### Confirmation

A command asks the author before it runs in one of two ways.

- **`confirm: true`** asks every time, with the fixed sentence `Run <title>?`.
- **`confirmWhen(props, ctx)`** asks only when it returns a sentence, and asks that
  sentence. It is for a command that needs confirmation in some states only, such as a
  delete in a project the app does not commit in. When it returns a sentence, that
  sentence replaces `confirm`'s fixed one, so a command that declares both still asks
  once.

The rules:

- **The question is asked inside the run step.** For a mutating command, that is inside
  the same turn of the serialized chain as `run`, so a `confirmWhen` sentence describes
  the state `run` will find. A mutating command queued behind it waits for the answer.
  `check` is not used for this: `exec` never runs it, and some checks are expensive
  (`pipeline.run` plans the project).
- **`stack.check` reports the sentence too.** Its answer carries `confirm` whenever
  `confirmWhen` would ask right now, so a form can show the sentence before the click. A
  command with `confirmWhen` and no `check` answers `undeclared` with the sentence, and
  counts as `checkable` in the catalog.
- **`exec` takes `confirmed: true`** from a caller that already asked, and then the stack
  does not ask. The command form passes it after its two-click guard, so a form is never
  followed by a second question. A command that calls `ctx.confirm` from inside its own
  `run` (`plugin.install`, `plugin.prices`) still asks, because it asks about something
  the caller did not.
- **`ctx.confirm` knows which command is asking.** The stack passes the command's `title`
  and the caller's `origin`, including when the command calls `ctx.confirm` itself.
- **A declined confirmation leaves no record.** `exec` answers `"<id>" was declined`. A
  `confirmWhen` that throws refuses in the same way, without running.

In the desktop app, `ctx.confirm` pushes a `command:ui` effect
`{ type: 'confirm', id, sentence, title }` to the window that ran the command, focuses it,
and waits for the answer on `command:confirm`. The renderer draws a small popup with the
sentence, Cancel, and a button labelled with the command's title
(`renderer/pathux/chrome/confirm.ts`). Every way of closing the popup answers no, and a
closed window or a workspace switch answers no for the questions parked on it. A second
question waits until the first is answered (`renderer/rules/confirm.ts`). The popup is not
the agent's confirmation card: that one belongs to the conversation, over
`permission:confirm`.

Main treats every `source: 'cdp'` call as confirmed (`runtime/execoptions.ts`), because a
script has no one to ask, and the anchor sweep and the guided tours run through CDP. The
agent never reaches the registry, so its own `confirm: true` tools and `ctx.confirm` calls
are what ask for it.

A command that throws still produces a record with `status: 'error'` and the error's
message. `exec` never throws for command-level failure; it returns a `CommandOutcome`
discriminated on `ok`.

Git state is recorded for provenance and does not affect control flow. A project need not
be a repo, so any failure reading it degrades to `{ head: null, dirty: false }` rather
than failing the command.

### `CommandRecord`

```ts
interface CommandRecord {
    seq: number; // total order within the session
    id: string;
    props: Record<string, PropValue>;
    invocation: string; // the DSL rendering — a copy-pasteable repro line
    source: "ui" | "menu" | "dsl" | "cdp" | "agent";
    mutating: boolean;
    gitHead: string | null; // document-repo HEAD at exec time; null outside a repo
    gitDirty: boolean; // whether the worktree was dirty when it ran
    startedAt: string;
    finishedAt: string;
    status: "ok" | "error";
    message: string;
    written?: string[]; // workspace-relative paths the command wrote
    error?: string;
    undo?: { pre: string; post: string; changed: boolean }; // tree hashes; absent ⇒ not an undo point
    stack?: "undo" | "redo"; // set on the stack's own entries, which are history, not undo points
    commits?: { repo: string; sha: string }[]; // what commit-on-save wrote; absent ⇒ nothing was
    commitDeferred?: true; // the commit joined a batch, so `commits` is absent for that reason
    rewrote?: { from: string; to: string | null }[]; // saves a sync gave new shas; `to: null` ⇒ dropped
}
```

`rewrote` is the one exception to the log's sha-keyed links staying valid. A `git.pull` or
`git.continueSync` that completes a rebase gives every unsent save a new sha, and the
record carries the table, old to new, so a commit's record is still found by walking the
tables newest first (`recordForCommit` in `packages/commands/src/provenance.ts`). See
[`history-pane.md`](history-pane.md#sync-is-a-rebase).

`onRecord` is a hook rather than a hardcoded write. The desktop app wires it to
`appendJsonl` at `vngen/state/commands.jsonl`, next to the pipeline's own `tasks.jsonl`.
Both are append-only logs that can be replayed and diffed.

### Every mutating command declares what it may touch

`Command.affects` names the subtrees a command may write, workspace-relative and
forward-slashed — the form `written`, `checkWrittenScope` and `DocNode.path` already use.
`@vn/commands` carries and serializes the field without reading it; the desktop app owns
the vocabulary and the rules, the arrangement `mutating` and `undoable` already have.

- **An upper bound, never a lower one.** A run that writes less than it declared passes,
  and nothing checks that a declared prefix is ever reached. `story.newShot` writes
  `vngen/work/shots/<scene>.json` only when there is something to write, and a lower bound
  would need a fixture per branch of every command.
- **The vocabulary is closed** (`apps/desktop/src/shared/affects.ts`). Twelve directory
  roots, five root files commands write, and two sentinels: `<user>` for the user-level
  configuration directory that `plugin.*` and `project.setKey` reach, and `<git>` for the
  repository itself (a commit, a tag, a remote, a rebase), which no workspace-relative
  path can name either. Neither is snapshotted, so a command declaring only a sentinel is
  never `undoable`. Without a closed list, `'scene'` for `'scenes'` declares a subtree
  nothing writes and every test still passes.
- **`keys` is a legal declaration.** `project.setKey` exists to write it, and refusing the
  root would make the one command that touches it undeclarable. Declaring it forces
  `undoable: false` by the rule below, which is the property that command's own comment
  argues for.
- **One rule ties it to `undoable`: a command opts into undo only when a snapshot would
  hold something it writes.** `snapshotted(prefix)` answers that, over `UNDO_EXCLUDES` and
  the `<user>` sentinel. The converse does not hold, so it is not stated as one: a mutator
  writing both a snapshotted document and generated output is ordinary. The first draft of
  the plan proposed a second rule with an exemption list for such commands, and measuring
  it put 25 of the 32 non-undoable mutators in the list, because `assets/manifest.json` is
  in the document class while `assets/objects` is excluded. It was dropped.
- **Three tiers read the field.** A registry test checks that every mutator declares a
  non-empty list drawn from the vocabulary and that no non-mutator declares one; the undo
  rule runs over all 94; and an executed tier
  (`apps/desktop/src/main/commands/tests/affects.test.ts`) runs 59 of them over two
  `@vn/testkit` projects and fails on a path the declaration does not cover, in the
  workspace diff or in the command's own `written`. `RUNS` and `SKIPS` partition the 94,
  so what the executed tier does not reach is a written-down list with a reason each.
- **The executed tier skips two paths.** `keys`, because a capture would read a credential
  into an in-memory blob store, and `.vnstudio/session.json`, because `SessionStore.set`
  schedules a debounced flush that would land during the next command's window.
  `vngen/build` and `vngen/state` are not skipped, unlike `UNDO_EXCLUDES`: a command
  writing generated output is what the tier exists to see.
- **The file commands refuse outside their declaration in `check`.** `doc.mkdir`,
  `doc.newFile`, `doc.move`, `doc.copy` and `doc.delete` declare `FILE_ROOTS`
  (`@vn/types`' `fileroots.ts`, re-exported by `src/shared/fileops.ts`: `wiki`,
  `characters`, `locations`, `archive`), and `rootProblem` refuses any other source or
  target before the command runs, so the declaration is enforced as well as tested.
- **`checkWrittenScope` is a separate rule.** Folding the checkpoint scope check onto
  `covers` would change behaviour for every checkpoint caller in a shared package, so the
  two matchers stay apart until `affects` has settled.

### Undo is opt-in, and rests on content-addressed snapshots

v1 shipped without undo on purpose, because a half-working undo on an author's only copy
of their screenplay is worse than none. Undo landed once the story editors made
destructive edits reachable from a gesture. Its shape comes from
[`../history/gitUndoOptions.md`](../history/gitUndoOptions.md) §8: it snapshots the
document tree, splits the snapshots by data class, and refuses rather than guesses when
the worktree moved. The mechanism underneath was git shadow commits until
[`../plans/archive/undo-refactor.md`](../plans/archive/undo-refactor.md) replaced it with
an in-memory store of the same shape; the three properties above are unchanged. The
original is written up in full in
[`../plans/archive/INDEX.md#command-undo-redo`](../plans/archive/INDEX.md#command-undo-redo).

- **Opt-in per command.** `Command.undoable` widened from `?: false` to `?: boolean`, and
  only document mutators set it. Those are every `story.*` command (the branch and
  coverage commands it shipped for, the prose edits, `moveShot` and the two outfit
  commands), plus `doc.write`, `doc.create`, `doc.rename`, `doc.mkdir`, `doc.newFile`,
  `doc.move`, `doc.copy` and `doc.delete`, which write documents by the same right, and
  `character.delete` and `location.delete`, whose every rewrite is a document. `doc.mkdir`
  is undoable in name only: an empty folder is in no snapshot, so its record has nothing
  to restore and undo walks past it. A move is representable because its pre and post
  snapshots hold the same blobs at different paths, and because `doc.move` refuses
  everything a snapshot skips (media, links, `.git`, an empty folder beside files), so a
  restore never leaves anything behind at the destination. The authored-input writers that
  followed set it too: `art.setNotes`, `project.setArtStyle` and the `prompt.*` chunk
  editors. A command whose writes are generated output stays out, as does one that
  straddles both classes. The `↺` column in the table below lists the full set. Read it
  there rather than counting here, because the set grows.
- **The store is `ContentStore` (`@vn/commands/snapshot`).** Files hash to blobs and
  directories hash to sorted entry lists, so identical directory states share a tree hash
  and comparing them compares one string. It holds bytes in memory and touches disk only
  to walk, read and restore. It uses no repository, no `git` binary and no object
  database. `apps/desktop`'s own file reads and writes go through the same store
  (main/filecache.ts), so a document the app just wrote is already hashed by the time the
  next snapshot reaches that path.
- **Bracketing.** With an `UndoJournal` wired, the stack captures the worktree before and
  after an undoable command and keeps the two tree hashes on the record. Snapshots are
  scoped to the document class: `UNDO_EXCLUDES` leaves out `vngen/build`, `vngen/state`,
  `assets/objects`, `keys/` and the session file, and the store leaves out media in every
  location it is stored in. That scoping is why a `pipeline.run` between two edits is not
  drift, and why the cost of a capture does not grow with the size of a project's art. A
  capture re-reads only the files whose `(mtime, size)` changed.
- **History lasts the session.** Nothing is written to disk to make a snapshot, so closing
  the app ends the undo history. Snapshots older than `keep` (50 commands) are dropped,
  and further snapshots are dropped while the store is over its byte ceiling. Undo then
  reports the missing snapshot instead of restoring an approximation.
- **`undo.changed` comes from a measurement, not from a command's report.** `undo.changed`
  compares the two trees, while `written` records what a command said it wrote. Two equal
  tree hashes prove that nothing changed. A `changed: false` record is walked past, so a
  no-op edit never becomes the undo point, unless it carries a sidecar (below).
- **Undo refuses on drift.** Undo hashes the worktree first. If that tree is not the
  candidate's `post` tree, something changed since the command ran, and undo declines by
  name rather than discarding it.
- Redo restores the post state and never replays `invocation`. A replay is a re-run, not a
  redo.
- **A stack without a journal behaves exactly as before.** `undo()` / `.redo()` refuse.

A restore writes only the files whose hashes differ and deletes only the paths the
snapshot recorded. A generated asset in a directory that undo empties is therefore left in
place, and a file that nobody edited keeps its mtime.

Undo and redo each append their own `CommandRecord` tagged `stack`, so `commands.jsonl`
records every command that touched the worktree.

### A sidecar keeps what the snapshot cannot

Undo is not snapshot-only. A command whose writes the snapshot cannot hold — media, rows
in `vngen/build/manifest.json`, the task log — may declare `sidecar`
(`packages/commands/src/command.ts`). `asset.collect` is the one command that does.

- **The token.** `run` returns `sidecar: <token>` in its output, and the stack stores it
  on the record. `asset.collect`'s token names its holding folder under
  `vngen/state/collected/`. A `run` that returns `noUndo` instead leaves no undo point at
  all, so Undo is disabled, naming the command (`asset.collect` with `keepForUndo` off).
- **Phases.** `beforeRestore` and `afterRestore` run on either side of the snapshot
  restore, in both directions, and each returns the paths it wrote. Those paths join the
  undo or redo record's `written`, and the record's `target` names the command it moved
  across, so the panes and `commands.jsonl` see what moved.
- **A sidecar never writes the document class.** A restore writes only the paths whose
  hashes differ between the checked tree and the target, so a document a sidecar wrote
  would survive the restore unnoticed.
- **Never walked past.** A collection that removes only project-root frames changes
  nothing in the snapshot, so its record carries `changed: false`. `undoCandidate` stops
  at a record with a sidecar anyway; otherwise undo would skip it and undo the delete
  before it.
- **Idempotent, and recorded when it stops.** A phase skips what is already done. When a
  phase or the restore throws part way, the stack writes an error record ("Undo of …
  stopped part way.") listing what did move. Running the undo again finds the tree already
  at the far side, skips the restore, and runs the phases to the end.
- **Release.** `release` gives up what the token keeps, at the first of these:
    - the journal drops the record's snapshots (`UndoJournal.prune` answers the seqs it
      dropped);
    - a later mutating command with no undo point is recorded, since undo cannot reach
      past it (`pipeline.run`, `agent.run`, `gengraph.run`, the `git.*` commands);
    - the record was undone and a fresh act clears the redo stack;
    - `dispose()`, before the workspace changes.
- **Quit releases nothing.** Quitting only flushes commits under a deadline; the app
  deletes every leftover holding folder on the next open, in `openRepos`, after the
  single-instance lock. `vnauthor` never deletes them, so it cannot destroy a running
  app's undo.
- **Why `asset.collect` passes the `restorable` rule.** It declares
  `affects: ['assets', 'vngen/build', 'vngen/state']`. `assets` is in the snapshot (only
  `assets/objects` is excluded), for `assets/manifest.json`, the one file it writes that
  the snapshot holds. The pictures under `assets/` are media, which the snapshot skips,
  and are the sidecar's to restore.
- **Guards the drift check cannot give.** `vngen/state` is excluded from the snapshot, so
  `asset.collect`'s phases check the task log themselves: undo re-appends a task's record
  only while its latest record is still the collection's tombstone, redo tombstones it
  only while its latest record is the one the collection replaced, and neither moves a
  file onto a path holding different bytes. Otherwise the phase refuses by name before
  writing. A terminal `vngen run` or a `vnauthor` between the collection and its undo is
  what this catches.

### Checkpoints group several commands into one undo point

A gesture that dispatches several mutating commands (path.ux's node editor deleting or
duplicating a multi-node selection, one command per node) would otherwise leave one undo
entry per node. `CommandStack.beginCheckpoint(shortLabel, message, scope)` /
`.endCheckpoint(handle)` bracket such a run so it lands as a single undo entry. The full
design and the five review rounds behind it are in
[`../plans/archive/undo-checkpoints.md`](../plans/archive/undo-checkpoints.md).

- **`scope` is a subtree declared by the caller, not a fact about a command namespace.**
  The checkpoint's snapshot (`UndoJournal.captureScoped`/`restoreScoped`) is confined to
  `scope`, which whoever opens the checkpoint decides. The caller is asserting that its
  commands write only within that subtree, and a successful command's own `written` is
  checked against `scope` after the fact; a mismatch is logged rather than refused. This
  sidesteps the general drift problem rather than solving it, and it is a separate matcher
  from [`affects`](#every-mutating-command-declares-what-it-may-touch), which is per
  command rather than per checkpoint. Deriving a checkpoint's scope from the `affects` of
  the commands it groups is a follow-up. A scoped snapshot does not record an edit outside
  `scope` (an authoring-agent write to a scene file, say), so its rollback has nothing to
  reconcile against such an edit. The cost is that one checkpoint can safely group edits
  only within one declared subtree.
- **One handle, one open checkpoint.** `CommandStack` is shared by every window, the
  agent, CDP and the DSL, and `beginCheckpoint` throws if a checkpoint is already open.
  `exec()` and `execDsl()` take an optional `CheckpointHandle`. A call tagged with the
  current handle chains onto the checkpoint's own serialized `tail` instead of
  `this.chain`. A call tagged with a stale handle (wrong seq, or no checkpoint open) is
  refused immediately. An untagged call made while a checkpoint is open queues behind it
  like any other in-flight mutation. That last case is the fallback for a caller that
  forgot to pass the handle; it is correct but unbatched. `CheckpointHandle` is
  deliberately just `{ seq }`, so it round-trips over IPC unchanged.
- **A failure rolls back the whole checkpoint**, not just the command that failed. An
  inner command's own catch and a `CHECKPOINT_TIMEOUT_MS` (120 s) timeout both call the
  same `failCheckpoint`, which restores `scope` to the checkpoint's `pre` tree, drops any
  still-pending deferred-commit record the checkpoint produced, and records a synthetic
  `stack.checkpointRollback` command so the reason lands in `commands.jsonl` rather than
  appearing as an unexplained clean-after-dirty worktree. No aggregate undo record is
  appended on failure, because from the author's perspective the checkpoint changed
  nothing.
- A successful close appends one aggregate `stack.checkpoint` record. Its `undo` spans
  `pre` to a pinning `captureScoped` of `post`. The capture pins rather than using
  `currentTreeScoped` so that the next `prune()` cannot collect the checkpoint's own
  `post` tree before anything reads it.
- **The renderer opens and closes a checkpoint from a widened, async delegate hook.**
  path.ux's `NodeGraphDelegate.undoStepBegin`/`undoStepEnd` (vendor/path.ux) take
  `Promise<void>` and `(shortLabel, message)`, so `apps/desktop`'s
  `GenGraphEditor.delegate()` can `await beginCheckpoint(...)` and `endCheckpoint(...)`
  there. `deleteSelected`, `duplicateSelected` and `singleUndoStep` are `async` for the
  same reason. An `AsyncGateHandler` locks input for the span, so a second gesture cannot
  open a competing checkpoint before the first closes.

### Commit-on-save is the journal's sibling

`Committer` is a constructor option on the stack, absent by default, the same way
`UndoJournal` is. A stack without one moves no ref at all. With one, every mutating
command that left something on disk produces a commit in each repo it touched. The commit
subject comes from `CommandRecord.message`, and provenance goes in `Vn-*` trailers. The
resulting shas are recorded on `record.commits`.

The committer and the journal are independent. A commit changes no file in the worktree,
so it cannot perturb a snapshot tree taken either side of it, and the two keep different
scopes on purpose. The committer takes the whole worktree (`git add -A`), while the
journal takes only the document class. A command whose implementation already commits
declares `commitsItself: true`, and the committer leaves it alone; that is how
`vnauthor`'s one-commit-per-approved-plan survives.
[`repos-and-commits.md`](repos-and-commits.md) covers which repos are involved, what the
message looks like, and why the CLI stays out of it.

A command that a gesture sends once per frame declares `defersCommit: true` instead. Its
commit joins a batch. The next non-deferring mutating command, an undo, a redo, a
workspace switch, a quit, or 1500 ms of idleness commits that batch as one. The record is
written as usual with `commitDeferred: true` and no `commits`. The flush runs before the
next command's `run` rather than before its commit, so that command's commit holds only
its own files. Mutating commands are serialized end to end so a commit still holds only
its own files when two arrive at once.

Neither commits while a rebase, merge or revert is in progress in a repository.
`Git.commit` throws `InProgressError` then, and `Committer.run` catches it, skips that
repository and reports it through `onSkip`. The guard is in the wrapper rather than in the
committer alone so that the agent's `git_commit`, the open-time sweep and the scaffolding
commits are all covered by one check: `add -A` during a stopped rebase would mark every
conflicted path resolved, markers and all, and the commit would be adopted as the replayed
save. The four sync commands that act inside a rebase (`git.pull`, `git.resolve`,
`git.continueSync`, `git.abandonSync`) are `commitsItself` for the same reason.

---

## The registered commands

The full list, generated from the live registry, is
[`command-table.md`](command-table.md); the same commands grouped by namespace are
[`command-namespaces.md`](command-namespaces.md). `pnpm gen:command-table` regenerates
both, and `pnpm lint` checks them for staleness, so neither can drift from the live
registry as a hand-maintained count would.

Every write goes through a command. The `story.*` branch mutators go through
`session.editBranches(decide)` → `planMarkerEdit` → `applyMarkerPlan` → reload, and the
scene editors through `session.editScene(decide)`, so no surface writes scene prose by
another route. Shot decompositions work the same way: outside the planner,
`work/shots/<sceneId>.json` is written by `story.newShot` and `story.deleteShot`,
`story.setCoverage`, `story.setOutfit`, `art.setNotes` (a shot "rung"), the `prompt.*`
chunk editors, `editScene` (which carries a shot's coverage across a split, merge or
delete rather than stranding it) and `story.decomposeAll`. Two of those create a
storyboard where there was none: `story.decomposeAll` asks the model, and `story.newShot`
creates one by hand. Once the file is written, it takes precedence from then on.
`vnauthor`'s `set_outfit` and its shot tools add no further routes: they run the same
`@vn/scriptedit` rules and get the same refusals.

**Only what a snapshot of the worktree can restore is undoable** — the eighteen `story.*`
ones plus `doc.write`, `doc.create`, `doc.rename`, `doc.mkdir`, `doc.newFile`, `doc.move`,
`doc.copy`, `doc.delete`, `character.delete`, `location.delete`, `art.setNotes`, the eight
`prompt.*` writers, `project.setArtStyle`, and the two `view.*` commands that write layout
templates. Those last two are the only undoable commands that are not document edits, and
they qualify for exactly the same reason: a template is an ordinary file in the project,
inside the class a snapshot covers, so undo puts the author's back. Which panes are open
is _not_ — that is a window fact remembered per install, which is why `view.applyLayout`
is neither mutating nor undoable. `asset.accept` and `asset.regenerate` write into the
generated class instead (a manifest, a status log), so neither is undoable and neither
needs to be: accepting again and regenerating again are both ordinary acts. `asset.upload`
is the same class — bytes and a manifest row in the base store — and an upload nothing
points at costs nothing, so it is not undoable either. `art.generate` and `art.redraw` are
the same shape — bytes and a manifest row, and undoing an image you paid for by deleting
it is not an improvement (a redraw files a _new_ sketch and leaves the original where it
is, so there is nothing to undo). `art.promote` writes across _both_ classes at once (a
location sheet, a manifest row, and a `done` record in the task log), which is exactly
what a document snapshot cannot restore, so it asks for confirmation instead of offering
undo. `asset.adopt` and `asset.replace` are that same act with the sheet write dropped —
the `done` record `tasks.jsonl` has no un-appending for is reason enough on its own, and
superseding is recoverable the honest way instead, by adopting the earlier hash back.
`gate.approve` straddles both data classes — undoing `character.md` would leave
`manifest.json` still marking the asset `accepted` — `story.export`, `story.screenplay`
and `pipeline.run` write only generated output, and `agent.run` owns its own commits, one
per approved plan. `workspace.import` restructures the whole worktree, which is what a
whole-tree snapshot is worst at, and the `<name>.fountain.imported` it leaves behind is a
reversal the author can perform; `workspace.reindex` writes one derived file, and undoing
it means running it again; `project.setKey` writes into `keys/`, which `UNDO_EXCLUDES`
keeps outside the snapshot on purpose, so no undo can write over or delete a credential;
`upload.files`/`upload.pick` copy bytes in from outside the tree _and_ close the
conversation that was open, which `vngen/state` being outside the snapshot means undo
could not put back; and `workspace.open`/`workspace.pick`/`workspace.create` write into a
_different_ tree than the one a snapshot covers, and switching workspaces drops the
journal along with the stack. The reasoning is in
[`../plans/archive/INDEX.md#command-undo-redo`](../plans/archive/INDEX.md#command-undo-redo),
and each command's own [`affects`](#every-mutating-command-declares-what-it-may-touch) now
states which subtrees the reasoning is about.

`view.*` commands run in the main process and push a `command:ui` effect that the renderer
applies (`applyView` moves the panes, `openPalette`/`closePalette` handle the palette).
The alternative would be a second, renderer-side registry, which would be one more thing
to keep in sync and which CDP could not reach.

An effect names an editor, never a room. The shell arranges panes in a mesh, so the whole
vocabulary is one flat list of editors in `apps/desktop/src/shared/editors.ts`, which is
browser-safe and imported by both halves. `prop.oneOf(EDITOR_IDS, …)` builds the props,
the header's View menu builds its items from the same array, and a stored layout names an
area by the same id. `checkEditorNames()` warns at boot if the renderer has not registered
an editor that a command offers. Main cannot see the editor registry, so without that
check a command would fail only when someone picked it.

**Main assumes the command will succeed, and the mesh corrects it.** `view.*` returns its
sentence (`Showing Coverage below.`) without waiting, because only the renderer tracks how
many panes exist. When the mesh cannot apply the view, `applyView` returns a different
sentence — `No pane is showing Inspector.`,
`This is the only pane — closing it would leave nothing.` — and the bridge reports that
sentence as an error. The `CommandRecord` still reads `ok`, because nothing was refused.
The command asked for something the layout had no room for.

`subject` names what the editor should show, in that editor's own vocabulary.
`view.open`/`view.focus` take it and publish it into the selection field the named editor
watches (`ui.docPath` for `wiki`/`documents`, `ui.assetHash` for `asset`), but only when
the mesh could show the editor at all, because a subject set on a pane that never opened
would move every other editor on that field instead. Routing per editor rather than always
writing `docPath` keeps an asset hash from arriving as a file path the wiki pane would try
to `doc.read`. `subject` is one optional prop rather than a second command, so "show me
her sheet" stays one act.

`where=elsewhere` means the pane is not placed on top of the one the author is looking at.
If a pane already shows the editor, that pane is focused. Otherwise the placement goes to
the biggest non-chrome pane other than the requesting pane. Only when the mesh has nowhere
else to put it does it split the requesting pane to the right. This exists because a click
in the documents tree opens the Asset editor, and a sidebar that replaced itself with the
asset it named would leave the author nothing to click next.

`where=window` is the one value that never reaches the mesh. It short-circuits in main
into `host.newWindow({editor, subject})` and returns the new window's index, because there
is no pane to split. The new window opens with whatever arrangement that window index last
had, with the named editor put in front of it. `where=window` is a `view.*` value rather
than a fourth `window.*` command so that "open the Asset editor over there" stays one
action however far away that window is.

### The `window.` namespace

The three commands are listed in
[`command-namespaces.md#window`](command-namespaces.md#window).

None of the three is `mutating`: a window holds a mesh of panes and nothing else, so there
is nothing to write, undo or commit. Both `close` and `quit` declare a `check` anyway. The
`check` does not refuse the command; it carries a note that a menu entry shows, so the
reader sees the consequence before pressing. `window.close` closes the window named by
`ctx.origin`. If `ctx.origin` names no window, `window.close` closes the focused window.

### `origin` — which window asked

`exec`, `execDsl` and `check` all take an optional trailing `origin: number`, an opaque
value that the framework never interprets; the desktop app happens to pass a window index.
It reaches a command as `ctx.origin`, and it lets `window.close` close the right window,
`view.*` push its effect into the requesting mesh, and `view.applyLayout` write the
requesting window's template key. `undefined` means that no caller (the agent, CDP, or
main itself) supplied one, and every consumer treats that as the focused window, because
that is where an unaddressed effect would land anyway.

It is applied as a shallow overlay on the context for each execution, and is never
assigned to the shared context. Commands still overlap. The stack serializes mutating
commands over the whole span from the commit flush through `run` to the commit, and leaves
non-mutating commands concurrent, so a non-mutating command can run alongside any other
command. A mutable `context.origin` set before `run` reads correctly until two windows
dispatch at once. The second write then lands while the first command is still awaiting,
and that command's effect goes to the wrong window. The bug is invisible in a
single-window app, and cannot be reproduced by hand in a multi-window app.
`packages/commands/src/tests/origin.test.ts` parks one command inside `run` while another
runs, and asserts both reads.

`origin` is deliberately absent from `CommandRecord`. The journal records what was done to
the project, not which window an author was looking at. Including the window would make
two identical acts diff differently, and windows do not exist on replay. `source` already
carries the distinction that matters: `ui`, `agent`, and `cdp`.

The `story.*` mutators follow the same rule one level down. Each mutator is one authorial
act, so a drag in the branch editor or the coverage timeline produces a single command and
a single `CommandRecord` rather than a stream of commands.

### The `doc.` namespace

`doc.*` lets a surface read and write a workspace document as text. The story editors work
in scenes, lines and shots; a character sheet or a wiki note has no such structure, so the
only interface to it is its bytes. The editors built on top are written up in full at
[`desktop-app-editors-misc.md`](desktop-app-editors-misc.md#wiki).

The rule governs bytes, not documents. A sheet's bytes move only through `doc.*`. A named
field inside one may also be set by a command that round-trips through `@vn/model`'s
`apply*Edit` serializers, which rewrite the key they were given and leave every other byte
— including the author's YAML comments — where it was. `art.setNotes` is the first such
command and `art.promote` the second (it adds one variant to a location's `variants:`
list), and both take the same write path that `vnauthor`'s
`edit_character`/`edit_location` take, so one authorial act still runs through one write
path. `scenes/**` still has exactly one write path, and it is `story.*`.

- **Reads are bounded and text-only.** `doc.read` answers
  `{ path, text, hash, bytes, encoding, implied }` for a file under the workspace, and
  refuses a path outside it, a file that is too large, and a file that is not text.
  `encoding` is what the bytes were decoded as (UTF-8, UTF-16 by its byte-order mark, or
  Windows-1252 when they are not valid UTF-8); a save always writes UTF-8, so editing an
  "ANSI" file transcodes it. `implied` is the entity kind the path's location implies
  (`conventionalKind`), computed in main so the renderer can hand it to `docKind` beside
  the `type:` tag it reads from the front matter and get the one answer main would; the
  Wiki pane picks its front-matter form from that answer. It is deliberately not
  `@vn/bible`'s `query`. The bible is reached by ranked excerpt so it never floods a
  context window, whereas a human editor needs the whole file in one read.
- **`doc.write` refuses a save by comparing content, not modification time.** It takes
  `seenHash`, the hash `doc.read` answered with, and refuses when the file on disk no
  longer hashes to it. Comparing mtime would refuse a file that was rewritten identically
  (an undo followed by a save) and would miss a write that landed inside the same second.
  An empty `seenHash` means the caller did not read the file first, which is only allowed
  when the file does not exist. `auto=true` marks a write the pane made on its own timer
  rather than on Ctrl+S; the write is the same, and its message (so its commit subject)
  starts `Autosaved` instead of `Saved`
  ([`repos-and-commits.md`](repos-and-commits.md#message-shape)).
- **A write to `scenes/**`is refused outright.** A scene has exactly one write
  path,`session.editScene`, and a text overwrite would bypass every rule in
  `@vn/scriptedit`. Two commands write a scene whole anyway, and neither is a document
  save: `git.restoreFile` puts back an earlier version, and `git.writeResolution` writes
  the author's merge of a file a stopped sync is waiting on. Both check the text before
  writing it — the first with `sceneTextProblem`, the second with `resolutionProblem`,
  which is stricter — and the second stages what it wrote, because the point of it is the
  decision rather than the bytes
  ([`history-pane.md`](history-pane.md#deciding-a-file-by-editing-it)).
- **The document is logged as a digest.** `prop.string(…, { digest: true })` marks a value
  that the `CommandRecord` must not carry verbatim. `formatCommand` and the record store
  `<sha256:bcded73b562b+566>` (twelve hex digits and the byte length), so `commands.jsonl`
  records which commands ran rather than holding a second copy of the author's prose. The
  value the command runs with is untouched. A digested invocation cannot be re-executed,
  and the record should not imply that a whole-file overwrite can be replayed out of a
  log. **The form uses the same flag.** `digest` is carried through `toCatalog` onto
  `CatalogProp`, and `CommandForm` draws a filled digest prop as a summary line
  (`21 KB — the arrangement, as the renderer serialized it`) rather than a textbox. A text
  field over bulk content composed by the caller is unreadable, and a single keystroke can
  corrupt that content.
- **A save reads only the front-matter.** Front-matter that will not parse is refused, and
  so is a save that drops a `type:` tag the file had, because dropping it deletes an
  entity. Front-matter that parses but fails the entity schema is saved, with the
  diagnostic recorded beside it, so that an author mid-thought is not trapped by a
  half-typed field.
- **`doc.create` scaffolds and does not compose.** The command takes a kind and a name and
  writes a sheet to the conventional path for that kind. `newCharacterTemplate` and
  `newLocationDoc` write `characters/<id>/character.md` and `locations/<id>.md`, the same
  scaffolds `vnauthor`'s create tools use. A note is written to `wiki/<id>.md` and holds a
  heading and nothing else, because `wiki/` is free-form and an empty front-matter block
  would be a shape the author has to delete. `newSkillTemplate` writes a skill to
  `.aiagent/skills/<id>/SKILL.md`. The command refuses an existing path rather than
  merging into one. `dir` files a note in a folder under `wiki/` instead of at its root,
  and is refused for the other kinds, whose sheets discovery reads only at the
  conventional path, and for a folder that is not there.

    The skill kind is the one place where the author's scaffold and the agent's write
    refuse under different conditions, and that difference is deliberate. `create_skill`
    goes through `writeSkill`, which refuses an existing directory, because the directory
    is the unit a skill occupies and the agent may not rewrite one that already holds a
    vetted `run.mjs`. `doc.create` goes through `checkDocWrite` with an empty `seenHash`
    and refuses an existing file. A directory a human put a script in therefore accepts
    the human's `SKILL.md` and rejects the agent's. That ordering is the intended one.

- **`doc.mkdir` and `doc.newFile` make a folder or an empty file.** Each takes `parent`
  and `name`, and refuses outside `FILE_ROOTS`, a name Windows would refuse, a name the
  folder already holds (case-folded on Windows and macOS), and a submodule that is not
  checked out. `doc.newFile` also refuses a media extension, which undo does not keep, and
  a path discovery would read as a character or location sheet, and it opens the new file
  in the Wiki editor when it is text (`open=false` to skip that). Both ask the window that
  ran them to expand the tree down to the new path, through a `docs` `reveal` push.
- **`doc.move` and `doc.copy` move or copy files and folders into a folder.** Both take
  `paths` and `into`; `doc.move` also takes `name`, which renames the one item it moves,
  so a rename is a move into the folder the item is already in. Both refuse outside
  `FILE_ROOTS`, across git repositories, into a submodule that is not checked out, and
  anything undo cannot hold, and a move refuses whatever would change an entity's id. A
  move rewrites the relative links that pointed at what it moved, except under `archive/`
  and `scenes/`, and tells every window what moved through a `docs` `moved` push; a copy
  that would collide takes a `-copy` name. The rules are written up in
  [`document-tree.md`](document-tree.md#moving-copying-and-renaming-files).
- **`doc.delete` deletes files and folders.** It takes `paths`, drops a path nested inside
  another it was given, and refuses outside `FILE_ROOTS`, a root folder itself, a path
  that is not there, a `.git` folder, and a character or location sheet, or a folder
  holding one. That refusal names `character.delete` or `location.delete`, because
  deleting the file alone would leave every scene, shot and pin that names the entity
  pointing at nothing. A media file is allowed, and the check says undo will not bring it
  back.

### Deleting a character, a location or a scene

`character.delete`, `location.delete` and `story.deleteScene` each delete one thing and
rewrite everything that refers to it, in one undoable command. The rules live in
`@vn/scriptedit` (`entitydelete.ts` and `lineops.ts`), so `vnauthor` gets the same
rewrites and refusals; the session writes the plan through `deleteEntity` or `editScene`.

- **`character.delete`** takes `character`, `lines` and `mergeInto`. `lines` decides what
  happens to the lines the character speaks: `narrate` (the default) keeps the words as
  narration, `delete` removes them, and `merge` gives them to `mergeInto`. It also clears
  `[[outfit:]]` markers naming the character, takes it out of every shot (a shot left with
  nobody becomes a background plate), and drops pins on its portrait, its sheet or any of
  its takes from every other prompt. It removes the sheet, `vngen/work/characters/<id>/`
  and, when nothing else is left in it, the conventional `characters/<id>/` folder.
- **`location.delete`** takes `location` and `replaceWith`, which is required while any
  scene is set there. Each such scene is set in `replaceWith` instead, keeping its
  heading's INT./EXT. and time of day, and its shots are restaged to that time of day, as
  `story.setHeading` does. Pins on the location's plates or takes are dropped. It removes
  the sheet and `vngen/work/locations/<id>/`. It is `confirm: true`.
- **`story.deleteScene`** takes `edges`: `bypass` (the default) points every `next` and
  choice that led into the scene at the scene's own `next`, and `cut` clears those `next`
  fields and removes those choices. A `bypass` of a scene that continues to nothing is
  refused with a pointer to `cut`, and so is one that would make a scene continue to
  itself. Deleting the entry scene moves `start:` to its `next`, which is why `affects`
  includes `project.yaml`. The agent's `edit_scene` sends no `edges`, and with no `edges`
  the rule still refuses while anything points at the scene.
- **The check reads as the plan.** Its lines say what the command rewrites, how many shots
  will be drawn again on the next run and how many of those are already rendered
  (`priceShotChanges` in `@vn/stills`), which files and folders it removes, which scenes
  and wiki pages still name the entity in prose (listed, never rewritten), and, last, what
  undo cannot restore: an approved portrait is media, so it is gone for good.
- **Where the app does not commit, removing asks first.** These three, `doc.delete`,
  `story.deleteLine`, `story.deleteLines`, `story.mergeScene`, `story.deleteShot` and
  `gengraph.delete` declare `confirmWhen` through `askBeforeRemoving`
  (`src/main/commands/helpers/removals.ts`). When the run would remove a file and the app
  does not own the project's repository, it asks with a sentence saying the removal can be
  undone only until the app closes.

### The `prompt.` namespace

`prompt.*` edits the composition an image is generated from. The prompt itself is still
derived (every builder assembles a `PromptChunk[]` and `renderPrompt` collapses it
byte-identically to the flat string it always produced), so these commands write an
override stored beside the authored input, and a project that runs none of them keeps
every task hash it had. The full statement is in
[`../plans/archive/INDEX.md#chunked-prompts`](../plans/archive/INDEX.md#chunked-prompts).

- **Each asset resolves to one rung.** Every command takes the asset `hash`, and the
  session resolves it to the rung that names the whole picture. A portrait resolves to the
  character, a sheet to the outfit entry, a plate to the variant, and a frame to the shot.
  An override can live in exactly one place, which keeps `prompt.info` and the pane from
  disagreeing.
- **`prompt.info` is the projection that both an agent and the pane read.** It reports the
  derived clauses, what the author did to each, and the single string that gets sent — the
  same `PromptView` the Asset editor draws, so the agent and the pane share one
  description of what a picture was asked for.
- **It costs money, on purpose.** Like `art.setNotes` and unlike a scene edit, an override
  sits in the prompt, so it re-keys exactly the tasks that rung reaches.
  `project.setArtStyle` applies the same rule at its limit, reaching every image task,
  which is why it is the one of these that confirms.
- **A condensation is stored and reused rather than recomputed.** `prompt.condense` stores
  the model's rewrite along with the chunks it condensed. When those chunks move, the
  stored text is still what gets sent, and the pane reports that the chunks have moved.
  `prompt.check` measures a hand-written or condensed prompt against the clauses by word
  overlap and reports the clauses it cannot find, so the reader knows where to look; it
  does not pass a verdict on the prompt.
- **`prompt.clear` removes overrides by part.** It accepts `chunks`, `order`, `custom`,
  `agent` or `all`, and the builders derive whatever remains. `mode` alone is not an
  override. Every mode falls back to the derived chunks when the shape it names is empty,
  so clearing the last edit clears the key rather than leaving an inert `prompt_override:`
  in the author's file.
- **A reference attaches to a clause, not to the prompt.** `prompt.addRef` marks a picture
  as evidence for one sentence, so muting that clause drops its references too. `ref` is
  either an asset hash or a slot address (`plate:cafe/night`). The address is the same
  string the pane prints, so an author can type the address shown on screen.
- **A linked reference stores a hash pin and the slot separately.** The task hashes over
  the pin, so approving a new plate upstream does not re-render the references that point
  at it. Those references are suspended instead. Suspension is transitive, derived by
  walking the graph on read rather than stored as a flag, and `asset.suspended` enumerates
  suspended assets in dependency order. `prompt.repin` clears suspension, and passing
  `regenerate=false` clears it without regenerating.
- **The graph is kept acyclic at write time, over slots rather than hashes.**
  `prompt.addRef`'s precondition refuses a reference that would close a cycle and names
  the whole path. A cycle raises no error; instead the scheduler stops making progress and
  reports nothing.

### Interactions: the gesture surface

A command names one thing the app can do. On the direct-manipulation surfaces, those names
leave out most of the interface. Nothing in `commands.json` says that `story.spliceScene`
is normally reached by dropping a card on a wire, that most wires would refuse that card,
or why they would refuse it.

An interaction names the gesture and offers a query rather than a list:
`targets(state, carried)` returns every candidate marked accept (with the invocation the
drop would run) or refuse (with the sentence the command itself would have given). An
interaction has no write path of its own. Every gesture terminates in a registered
command, and `InteractionRegistry.verify` fails the build if an interaction names a
command that does not exist.

Nine gestures are declared in `apps/desktop/src/shared/interactions.ts`: the branch
editor's `branch.connect`, `branch.splice` and `branch.unwire`, the coverage timeline's
`timeline.cover`, `timeline.create` and `timeline.reorder`, the script's
`script.moveLine`, the asset pane's `prompt.reorder`, and the Page editor's `page.letter`
(a line dragged onto a panel, one verdict per panel). The file sits beside `branchops.ts`
and delegates to `@vn/scriptedit`'s `lineops`, `coverage`, `shotcreate` and `panels`
modules, and it is shared for the same reason those modules are. `BranchEditor` runs
`branchSplice.targets` to draw its mid-drag verdict overlay, the `Timeline` evaluates
`timelineCover.targets` once per grab for its notice, and `interaction.targets` runs the
same call in main, so an author and an agent are told the same thing about the same drop.

`script.moveLine` was declared and tested with no surface. The layer is worth having on
its own: an agent can ask which insertion points in a scene would reorder anything and get
each one along with the `story.moveLine` call it would run, and could do so before any
drag existed to make it. STUDIO's script column is now the first consumer, and becoming
one required no new decision. The column's targets are insertion points, so there is one
more target than there are lines (`top`, then one after each line). A drop that would
reorder nothing is left out rather than reported as an accept, so the column shows no
insertion rule where a drop would change nothing.

```sh
node scripts/vn-cdp.mjs "interaction.targets(interaction='branch.splice' carried='arrival')"
#  0 of 5 target(s) would accept arrival.
#  refuse · arrival#choice:0 · arrival cannot be spliced into its own edge.
#  refuse · greet#next · arrival already forks into 2 choice(s), and a scene's next is only
#    followed when it has none — the spliced edge would never be taken.
```

The full design (including what is deliberately not an interaction) is in
[`../plans/archive/INDEX.md#interaction-model`](../plans/archive/INDEX.md#interaction-model).

`CommandHost` bundles the app-specific services every command receives:
`{ session: WorkspaceSession; state: SessionStore; ui(effect: UiEffect): void; check(id, props) }`.
`state` holds persisted UI state. It is deliberately not called `session`, because
`session` is already the backend session. `check` queries the stack's own preconditions,
and commands reach it through the host because a command cannot import the stack that runs
it.

Four state types now pass through `targets`, so `interaction.targets` builds the state
each named gesture is judged against. A `timeline.*` gesture is judged against one scene
and takes a `scene` prop. A `prompt.*` gesture is judged against one asset's composition
and takes an `asset` prop. A `script.*` gesture receives every scene as its chunk parses,
because a line id names its own scene and a `scene` prop would be redundant. Every other
gesture receives the branch graph. The registry is untyped in its state
(`InteractionRegistry`, `State = any`) for the same reason. The carried value is always a
string. An interaction with structure encodes it (`arrival__beat1#end`) and parses it in
`targets`, refusing a token that names nothing against the `UNRESOLVED` target.

### Effects: what a surface does to itself

A command names something the app does to the project. Most of what a pane's controls do
is not that: a row selects a scene, a twisty opens a tree node, a button drops a menu or
reloads a pane, a handle arms a drag, an arrow undoes. Those were closures with no name,
so the derived UX model could not list them and no rule could read them.

An effect is a registered name for one of those. Twelve are declared in
`apps/desktop/src/shared/effects.ts` (`ui.publish`, `tree.expand`, `menu.open`,
`popup.open`, `popup.close`, `pane.view`, `pane.scroll`, `pane.pin`, `screen.arrange`,
`drag.start`, `history.move`, `agent.answer`), each with a title, a description and typed
props whose closed values are `prop.oneOf` lists. `EffectRegistry` in `@vn/commands` holds
them beside the commands, and its `verify` fails the build if an effect id is also a
command id or a `drag.start` value names no interaction. `catalogOf` projects them into
`commands.json` under `effects`, additive like `interactions`, so a consumer that knows
only commands reads the file unchanged.

An effect has no `run`, no `check` and no provenance. Its handler stays a closure in the
renderer, given to `act()` beside the offer that names it, and the palette, the DSL and
CDP cannot run one: `vn.exec('pane.view(what=reload)')` is not a thing. A control's offer
lists what its click does in order, a command or an effect first and a `then` list after,
and the anchor layer and `ux-model.json` record the list as written
([`guided-tours.md#offers`](guided-tours.md#offers)). That is the one place the "every
desktop action is a registered command" rule bends: an effect is registered and named, but
only a click reaches it.

### Preconditions: asking before acting

An interaction reports whether a drop would work for a gesture. `check` reports whether a
command would work:

```ts
type CheckResult = { ok: true; note: string } | { ok: false; reason: string };
interface Command<M, Host> {
  check?(props: PropsOf<M>, ctx: CommandContext<Host>): Promise<CheckResult>;
}
stack.check(id, props): Promise<{ state: 'accept' | 'refuse' | 'undeclared'; message: string }>
```

There are four rules, and the third state matters most:

1.  1. **Absence maps to `undeclared`, never to `accept`.** Reporting "nobody wrote a
       check" as "would succeed" is the only way the report can be wrong, and it would be
       wrong by default for every command nobody has covered.
2.  2. **A check reports the state at the time it runs.** The workspace can change between
       check and exec, and `run` re-decides each time and is the only authority. `exec`
       does not call `check`.
3.  3. **A check reads and does not write** — each check performs a load and then a pure
       decision, so repeating a check is safe.
4.  4. **Only mutating commands declare one.** A read has nothing to prevent. A test
       asserts the list.

The `story.*` checks run the same pure decision the command runs (`branchops`,
`setCoverage`, `@vn/scriptedit`'s `lineops`), taken against a freshly read graph and then
discarded. A check therefore shows the refusal the command itself would produce, and the
mid-drag overlays follow the same rule. For the nine prose editors this extends past
refusals to cost: a check reports the same storyboard fallout the run reports
(`1 shot(s) lose 3 line(s) of coverage, 1 already rendered`), because both read it off the
same plan. `gate.approve` checks whether the character exists and whether the hash is
among its candidates. An already-approved hash produces a note rather than a refusal,
because re-approving is how an author changes their mind. `pipeline.run` refuses only when
`mock: false` and no key resolves. That condition is certain and is expensive to discover
by running. It reports pending work and the gate as its note, because answering "is
anything plannable" requires planning, which would write.

`checkable` on each catalog entry marks the commands that have a precondition to ask.

```sh
node scripts/vn-cdp.mjs "command.check(invocation=\"story.setNext(scene='arrival')\")"
#  story.setNext: refuse — arrival has no next scene to clear.
node scripts/vn-cdp.mjs --raw "window.vn.check('pipeline.run', {mock: false})"
```

The full design (and why this is not the same function as `targets`) is in
[`../plans/archive/INDEX.md#preconditions-and-timeline-interaction`](../plans/archive/INDEX.md#preconditions-and-timeline-interaction).

---

## Reaching the commands

### From the renderer

These invoke channels go on the existing typed IPC map (`apps/desktop/src/shared/ipc.ts`)
along with one event channel:

```ts
'command:catalog': () => CommandCatalog;
'command:exec':    (r: { id?; props?; dsl?; source? }) => CommandOutcome;
'command:check':   (r: { id; props? }) => CommandCheck;
'command:history': (limit?: number) => CommandRecord[];
'command:undo' / 'command:redo': () => CommandOutcome;
// event:
'command:ui': UiEffect;
```

The pre-existing channels (`gate:approve`, `pipeline:run`, …) still work, so the renderer
can migrate to commands incrementally rather than all at once.

`UiEffect` also carries an `{ type: 'undo'; state; revision }` member, pushed from
`onRecord` after every command. The topbar's undo/redo affordances therefore stay current
whichever caller ran the command, and never poll. `revision` counts undo/redo moves only,
and the shell remounts the room when `revision` changes, because a room does not make
undo/redo writes itself.

While wiring this up, `registerIpc()` gained a typed `handle<C>()` wrapper that registers
against `InvokeChannels`, so a handler's signature must match its declared channel. The
old hand-annotated `ipcMain.handle` calls allowed a mismatch, and some handlers did
diverge.

### From the palette, or from a command's own dialog

The Ctrl+Shift+P palette (`renderer/pathux/chrome/palette.ts`) reads the catalog rather
than a hand-kept list. It fetches `command:catalog` once from the live registry (never
`dist/commands.json`) and lists the entries that match the query. A newly registered
command therefore appears in the palette with no palette edit at all, which is why the
claim at the top of this document ("the palette … reaches the same registry") holds.

Finding a command and filling it in are separate jobs, and only one surface does both. The
palette finds commands. A caller that already knows which command it wants (a menu entry,
the gate bar, or a right-click that needs an argument) calls
`openCommandDialog(id, props)` and gets that command on its own: its title, what it does,
its fields, its verdict, Cancel, and a button labelled with the command. The dialog has no
search box and no list of eighty-odd other commands to scroll past. Both are
`Screen.popup`s inside the path.ux mesh rather than OS windows, and both host the same
`renderer/pathux/commands/commandform.ts`, so every rule below holds in either.

- **The form is generated from `props`.** Each `CatalogProp` becomes a checkbox
  (`boolean`), a path.ux dropdown (`enum`, options from `values`) or a text/number input;
  a list is edited as comma-separated text. `blankProps` seeds the form from each prop's
  `default`, so the submitted values match what `coerceProps` would accept. A command with
  no props runs directly from its row.
- **A `directory` prop gets a Browse… button and can still be typed into.** The button
  `exec`s `workspace.chooseDirectory` (a non-mutating command with no props that returns
  the chosen absolute path, or `Cancelled.`) and writes the result into the field. The
  chooser sits beside the field rather than blocking access to it, and it is a command
  rather than an IPC channel so that CDP and the agent reach the same act.
  `workspace.create` can therefore collect a folder, a title and a checkbox in one form
  rather than requiring a path to be typed.
- **A `multiline` prop gets a plain `<textarea>`, shared across the app.**
  `renderer/pathux/widgets/writingbox.ts` is the one writing surface, and it is
  deliberately not path.ux's `textarea()`. That widget is a `contentEditable` rich-text
  editor with a formatting toolbar and `innerHTML` for a value, so it stores markup where
  a command expects a string. `writingbox.ts` stops its own keydown (as every other text
  surface in the app does), and the report preview draws the same widget.
- **A `string` prop whose values the project already holds gets a dropdown.**
  `FormOptions.choices` is a function of the current values that returns rows per prop
  name, so the rows it offers may depend on the values already filled in. The efforts a
  model supports, for example, depend on the model chosen in the same form. Choices are
  not `enum`, which bakes its `values` into the build-time catalog, and a list of the
  scenes in this project is not part of a command's vocabulary. Each row carries its own
  tooltip, so a reader sees what a choice costs before making it rather than only in the
  verdict afterwards.

    Every form receives one of these lists by default. `renderer/rules/vocabulary.ts` maps
    prop names to what they name: `scene` and `goto` to the project's scenes, `character`
    and `characterId` to its cast, `thread` (and `id`, on the three thread commands alone)
    to its conversations, and `model` and `effort` to what the API takes.
    `renderer/pathux/commands/vocabulary.ts` reads the snapshot behind it when the palette
    or a dialog opens. If a caller supplies its own `choices`, that list is merged over
    the top and takes precedence.

    A prop is only listed when every value the command accepts is in the list: `into` on
    `story.splitScene` names a scene that does not exist yet, so it stays a field. A list
    may be wider than the accepted set (`character` offers the whole cast where
    `story.setOutfit` takes one of the shot's subjects) because the form already draws the
    command's own refusal for the rest. A list of more than twelve rows opens in the
    dropdown's `searchMenuMode`. A value none of the rows carry gets a row of its own
    saying so, since showing the first option instead would report a value the author
    never chose. An empty list draws no row at all, so effort disappears for a model with
    no reasoning setting rather than inviting an unsupported value.

- **A prop that holds an asset shows the gallery beside it.** `hash` and `ref` draw a
  Pick… button that opens path.ux's `pickAssetPopup` over the form, using a snapshot of
  `asset.list` ([`asset-picker.md`](asset-picker.md)). The field stays typeable, as the
  `directory` field does: `ref` also takes a slot address, and a hash can be pasted. This
  popup opens over the form's own popup, and it handles both the press that dismisses it
  and Escape, so neither closes the form beneath it.
- **A toggle does not rebuild the form.** A `boolean` is a `check-x` that carries its own
  state, so flipping it rechecks and redraws nothing else. Rebuilding the form under a
  widget would take away the focus that widget just received.
- **`mutating` is marked `writes`; a command that asks takes a second click.** That is a
  `confirm: true` command, or one whose check carries a `confirm` sentence. Between the
  two clicks the button reads `confirm — <label>`, and a `confirm` sentence is drawn
  directly above it, one paragraph per line. The second click runs the command with
  `confirmed: true`, so the popup does not ask again.
- **`checkable` entries show their verdict, re-asked on every keystroke.** The verdict
  comes from `command:check`, so it has the same three states the command declares:
  `accept` and `refuse` render inline (✓ / ✕ with the sentence the command supplies), and
  `undeclared` renders nothing at all, since a command that states no precondition
  supplies no verdict to show. The verdict never gates the run; a refusal surfaces as the
  execution error from the stack, which decides again on its own. The verdict is also
  re-asked after every run, since running a command can change what its own precondition
  evaluates to.
- **The verdict redraws by itself.** The verdict occupies its own strip inside the form,
  because a recheck runs on every keystroke and rebuilding the whole form would tear out
  the field being typed into. A field that survives one character and then vanishes leaves
  the command with no way to take an argument at all.
- **A form opened on a command lands in its first text field.** In the palette, focus
  belongs to the search box only while the author is searching, and a dialog has no search
  box at all. An author who picked the command off a menu means to fill its first field,
  and text typed into a filter instead looks the same as a broken entry.
- **Focus and hover do not navigate to a row.** They only arm the check, so the verdict
  can be read before the click that opens the form or runs the command.
- **Execution runs through `command:exec` with `source: 'ui'`** — the same stack that
  `window.vn.exec` and CDP reach, so provenance, history and undo are identical no matter
  who ran the command. When a `mutating` command lands, the shell re-reads the workspace
  index and remounts the room, exactly as it does for undo, because a room did not make
  those writes itself.

`renderer/rules/catalog.ts` handles filtering, blank values and field coercion, and
`renderer/rules/vocabulary.ts` records which prop takes which list. Both have `tests/`
siblings. `commandform.ts`, `palette.ts` and `dialog.ts` stay thin rendering code.

### From a right-click

The document tree's context menus make the same case as the palette: they are a third view
of the catalog, and the view where `check` does the most work. An entry is an invocation
(a command id and its props) rather than a callback, and the menu resolves it twice:
through `command:check` before it is drawn, and through `command:exec` when it is clicked.
Three bespoke `contextmenu` handlers that call `exec` without checking first would offer
actions the command would refuse.

- **A refused entry stays visible and reports its reason.** path.ux's menu template has no
  per-item disabled state, so a refused entry draws as `⃠ Accept`, and clicking it reports
  the command's own sentence in the message line instead of executing. Hiding the entry
  would leave the author guessing why the option they remember is gone. `check` exists to
  produce that sentence, and the sentence should reach the surface that invoked the
  command.
- **`undeclared` does not grant permission.** A command with no check draws enabled (the
  same three-state contract) but nothing synthesizes an `accept` for it. A missing check
  carries no information, in a menu as anywhere else.
- **Checks are awaited before the menu opens.** `startMenu` is synchronous, so the handler
  gathers every verdict first. Each check is a read-only preview over state main already
  holds. If a check ever becomes slow enough to notice, fix that check rather than opening
  the menu before its verdict arrives.
- An entry needing an argument opens that command's dialog pre-filled, and so does every
  entry marked `confirm: true`. A form is where the author types a command's arguments and
  where the form shows what the command is about to do, and the author has already found
  the command by right-clicking, so they get the one command rather than the finder. Such
  an entry is deliberately not checked, because its props are incomplete by design and a
  check would refuse only over the blank the author is on their way to filling in.

`renderer/pathux/doctree/doctree.ts` holds a pure table of the entries each node offers.
`renderer/pathux/chrome/contextmenu.ts` resolves a verdict to a menu item; it is pure and
testable under node because it imports no `pathux`. `renderer/pathux/chrome/showmenu.ts`
is the half that opens the menu, and it is verified live over CDP as every other surface
is. The tables are in [`document-tree.md`](document-tree.md#right-click-menus).

The menu bar does not work this way. `header.ts` builds the app and View menus with the
bar, synchronously, and half their entries are shell actions rather than commands: Quit,
Split Area, Undo and Plan ⇄ Execute reach no registry, because no registry exists for them
to reach. Those menus therefore run the entry and then report the result, so `exec` states
the refusal after the click instead of showing it beforehand, and the reader gets the same
message one step later. They do keep one rule from the right-click menu. An entry opens
the command's own dialog when the command has something to collect (`workspace.create`'s
folder, title and checkbox) or something to confirm (`pipeline.run`, `upload.pick`), and
runs outright when it has neither (`workspace.pick`, `workspace.reindex`), because an
empty form is friction rather than a safeguard. Command Palette… is the one entry that
opens the finder, since that entry exists to find a command.

### From DevTools or CDP

The preload exposes a second bridge (`window.vn`) over that same IPC:

```js
await vn.catalog();
await vn.exec("view.open(editor='timeline' where='below')"); // DSL form
await vn.exec("gate.approve", { characterId: "aiko", hash: "9e0a1b" }); // id + props form
await vn.check("gate.approve", { characterId: "aiko", hash: "9e0a1b" }); // would it run?
await vn.history(5);
```

It lives in the preload rather than in React so that it exists before the app mounts.
Scripting depends on it being available that early.

**CDP is opt-in in the app, and on by default in the developer launchers.** Setting
`VN_CDP_PORT` makes the app open Chrome's own remote-debugging port, bound to `127.0.0.1`.
The port grants full control of the renderer, so `src/main/index.ts` never opens one
unless asked, and nothing sets the variable in a packaged app. The two ways a developer
starts the app default it to `9222` instead: `scripts/dev.desktop.mjs`

`scripts/vn-cdp.mjs` is the driver. It fetches `/json/list`, picks the page target, and
evaluates against `window.vn`:

```sh
node scripts/vn-cdp.mjs "workspace.index()"
node scripts/vn-cdp.mjs "view.open(editor=play)"   # visibly opens a pane
node scripts/vn-cdp.mjs --catalog
node scripts/vn-cdp.mjs --history 5
node scripts/vn-cdp.mjs --undo                     # and --redo
```

A failed or refused command exits non-zero, so a shell can compose it with other commands.

### From the agent

`CommandSource` includes `'agent'`, so the supporting code is in place. Wiring the
authoring agent's tool loop to the registry is a follow-on and has not shipped.

The agent and the commands share the decisions rather than the transport, and the shared
decisions matter more than the transport does. `vnauthor`'s `edit_scene` tool takes an
`op` named after the `story.*` command it mirrors and calls the same `@vn/scriptedit`
rule, so the agent gets back the same refusal sentence the author reads mid-drag, and the
storyboard fallout is accounted for once, in one place. `set_outfit` uses the same
arrangement over `story.setSceneOutfit` / `story.setOut

---

## The catalog

`toCatalog(registry, source, interactions?)` projects the registry into a serializable
shape. The optional third argument adds an `interactions` array, which holds everything
about a gesture except `targets`, because `targets` is meaningful only against live state.
The array is additive, so a consumer that knows only about commands reads the same file
unchanged. Each command entry carries the metadata, a `props` array, a ready-to-paste
`usage` template (`gate.approve(characterId='' hash='')`, built by formatting
type-appropriate placeholders), and a JSON Schema for the props object.

```jsonc
{
    "id"       : "view.focus",
    "title"    : "Focus an editor",
    "mutating" : false,
    "confirm"  : false,
    "undoable" : false,
    "checkable": false,
    "props": [
        {
            "name"    : "editor",
            "kind"    : "enum",
            "required": true,
            "values"  : ["branches", "script", "…"],
        },
    ],
    "usage"    : "view.focus(editor='branches')",
    "schema": {
        "type"                : "object",
        "properties": {
            "editor": {
                "type"       : "string",
                "enum"       : ["branches", "script", "…"],
                "description": "…",
            },
        },
        "required"            : ["editor"],
        "additionalProperties": false,
    },
}
```

`pnpm build` writes it to `apps/desktop/dist/commands.json` via
`scripts/gen-command-catalog.mjs`, which esbuild-bundles a tiny `catalog-entry.ts` and
`require`s the result. That entry point is kept separate from `commands/index.ts` so the
generator never pulls in Electron. Keeping Electron out also lets jest construct the
registry in a plain Node process, because the command modules reach the session only
through a type-only import.

The `command:catalog` IPC channel serves the live registry rather than the file, so the
app never reads a stale catalog. The file exists for external tooling, and a test asserts
the two are equal.

Both go through one function, `catalogOf(registry)`. They did not at first. The channel
called `toCatalog(registry, '@vn/desktop')` and the generator called
`toCatalog(…, desktopInteractions)`, so `window.vn.catalog()` claimed the app had no
gestures while `commands.json` listed five. The equality test could not catch the
mismatch, because it compared the file against the generator's projection rather than the
channel's. Two call sites building the same value caused the bug, and the fix was to have
one.

The `schema` field is the repo's first JSON-Schema emission that does not go through zod.
`NativeAgentBackend` currently advertises a hand-written `LOOSE_PARAMS`. Feeding it these
schemas instead is an obvious follow-on.

---

## Testing

- `pnpm exec jest --selectProjects @vn/commands` covers DSL parse/format round-trip and
  error columns, prop coercion and defaults, required-missing and unknown-key rejection,
  stack record contents (seq order, `gitHead` populated, error records), `check`'s three
  states and its refusal to let a crashed check read as the command's own reason, catalog
  schema shape, undo candidate selection and its refusals, and the journal itself against
  a real temp repo. The journal's whole job is git behaviour, so mocking git would test
  nothing.
- `pnpm exec jest --selectProjects @vn/desktop` — checks the registry's namespaces and
  ids, that every prop carries a description, that the mutating set is exactly the
  expected commands, that only the document writers are undoable and that every undoable
  command mutates, that the commands declaring a precondition are exactly the mutators
  (minus `agent.run`, whose answer comes from a model), and that the generated
  `commands.json` deep-equals the live registry (skipped when the file hasn't been
  generated).

---

## Follow-ons

The following items are deliberately out of scope for v1, in rough order of value:

1. ~~**Make `renderer/app/Palette.tsx` data-driven** off `command:catalog`.~~ **Shipped**
   as step 7 of
   [`../plans/archive/INDEX.md#allocated-line-ids`](../plans/archive/INDEX.md#allocated-line-ids)
   — see [From the palette](#from-the-palette-or-from-a-commands-own-dialog).
2. ~~**Route `confirm` through the renderer.**~~ **Shipped** as stage 1 of
   [`../plans/archive/deleting-things.md`](../plans/archive/deleting-things.md) — see
   [Confirmation](#confirmation).
3. **Feed `CatalogEntry.schema` to `NativeAgentBackend`** in place of `LOOSE_PARAMS`.
4.  4. **Undoable `gate.approve`**, which needs `manifest.json` re-pointed alongside the
       document restore. Undo left this straddling case out.
