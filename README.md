# dsh-tui-pi

A backend plugin for [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI) that drives
the user's own `pi` (pi coding agent) over its RPC mode: one child process,
JSONL over stdio, no npm package of pi's to bundle and nothing installed behind
the user's back.

## Install

This is a dsh-tui plugin: it runs inside a dsh profile, so `dsh` has to be
installed and the TUI has to already exist as a profile. The plugin does not
carry a TUI of its own.

```sh
npm run build                                               # produce lib/
dsh plugin --profile dsh-tui add /path/to/dsh-tui-pi        # a directory
dsh plugin --profile dsh-tui add ./dsh-tui-pi-0.1.0.tgz     # a packed tarball
```

Then make sure the package is a profile *layer*, because the assembly reads
`dsh.profile.bundles` and nothing else:

- dsh 0.2.2-rc.5 and the versions around it install the package but do **not**
  append it to that list. Edit `$DSH_HOME/profiles/dsh-tui/package.json` and add
  the package name to `dsh.profile.bundles`:

  ```json
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-harness-tui/dsh-tui",
        "@twilightrain/dsh-tui-pi"
      ]
    }
  }
  ```

  Without that line the plugin is installed as a plain dependency: no error, no
  picker row, nothing to see. Check this first when the backend does not appear.
- Newer dsh versions are documented to append it themselves when the package
  declares `dsh.bundle`; if the line shows up on its own, no edit is needed.

Restart dsh-tui afterwards: the picker reads installed bundles at boot, so a
plugin that has just been added does not appear until the next start.

## What it needs

- A runnable `pi` (validated against 1.6.0). `DSH_TUI_PI_BIN` points at an
  install outside `PATH`.
- No version gate: a version other than the validated one is reported, not
  refused.

## What it does

Talking, streaming, steering, queueing, cancelling; tool cards, thinking text,
usage; model switch and thinking level; manual compaction; command list;
context usage; fork and conversation rewind; session list, resume, rename,
delete; images; and the doctor lines that show pi's path, version, the current
session file, where the session directory came from and the model in use.

## What it does not do

Approvals, structured questions, permission modes, subagents, background tasks,
MCP status, side queries, account login, relay channels, goals, accent colours,
initialization, per-message retraction. `pi`'s RPC has no command for them.

## Two things that read wrong at first

- A fork moves the process. `pi`'s own `fork`/`clone` switch the running process
  to a new session file, so this plugin forks inside a short-lived child and
  closes it right after: the live session stays untouched. Rewind only rewinds
  the conversation; restoring files is refused with a sentence that says so.
- Queued message ids are inferred. `pi`'s `queue_update` carries text only, and
  the dock matches entries back by text and position.

## Checks

```sh
npm run selfcheck   # 31 checks, no pi binary needed
npm run check       # build + selfcheck
```

The self-check covers framing, live translation, history replay, the declared
event set and the session directory layout. What it cannot cover is a real
child process: that needs a `pi` and a model endpoint, and is done by hand.

## Notes for whoever changes this package

`src/agent/` and `src/adapter/ports/` are copies of dsh-tui's own type
declarations (0.20.2), because the released package does not publish a backend
authoring subpath. They are type-only and self-contained; when the host adds
such a subpath, delete the copies and import from it.
