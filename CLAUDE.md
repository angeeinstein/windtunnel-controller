# Notes for working on the wind tunnel controller

How the owner wants this project built. Read this before changing anything. The reasons
for single decisions are in [docs/06-decisions.md](docs/06-decisions.md); what is done,
tested and still open is in [docs/07-status.md](docs/07-status.md).

## Quality over compatibility, but measurements are kept

The Pi can be rebuilt from this repository at any time (reflash, run the installer), so:

- **Prefer the clean design.** When a better layout, format or structure replaces an old
  one, change to it fully. No fallbacks, converters or special cases that keep the old
  form alive beside the new one.
- **Remove what is no longer needed** in the same change: old code paths, settings that
  nothing reads, documentation of the old way.
- **No compatibility with older versions yet.** The system does not run on the real wind
  tunnel yet, so build the best setup even when it breaks older things: a new node
  firmware may need the new server (and the other way round), a server rollback need not
  keep newer nodes working, and protocols and endpoints may change freely. The owner will
  say when it runs on the tunnel; until then, do not add anything only to keep an older
  version working.
- **Except recorded data.** Measurements, runs, calibrations and the settings people chose
  cannot be measured or chosen again. Never delete or silently change them. If a format
  change would touch them, ask the owner first.

## Working conventions

- **Never work on `main` directly.** Work on a branch; changes reach `main` only through a
  pull request.
- **GitHub Actions minutes cost money.** CI runs only on pull requests that are ready and
  on `main` (not on pushes to a branch). So a pull request is opened as a **draft**,
  reviewed there, its findings fixed with the checks run locally, and only then marked
  ready, which runs CI once. Fixes are pushed together, not one push each.
- **Review:** ask Codex on the draft (`@codex review`), check each finding, fix the real
  ones, answer and resolve the threads, and ask again until it finds nothing. For larger,
  security or fan-safety changes, also have separate reviewers with a fresh context look
  at one area each (security, firmware, data, frontend). Codex may not always be
  available; then a fresh-context review takes its place.
- **Merging:** once CI has passed and no finding is open, merge it yourself (a merge
  commit, like the ones before) and tell the owner. If something is still unclear, leave
  the merge to the owner.
- Small changes may wait on the working branch and go into the next pull request.
- **Help pages:** a change that touches a screen or what a feature does updates its help
  article(s) in `frontend/src/help/` in the same pull request, and its screenshots
  (`frontend/scripts/help-shots.mjs`, see `frontend/src/help/README.md`). New screens and
  dialogs get a help button to their article.
- **Test what can be tested here:** run the changed scripts, render the changed pages, and
  write down in the pull request what could not be tested (the Pi, the ESP32s, the tunnel).
- **Write for a person reading it the first time:** plain words in the UI, the CLI output
  and the docs.
- For screens people use, look at how established apps solve the same thing before
  designing, and take inspiration from them.

## Releasing node firmware

Change `firmware/VERSION`, merge that, then create the release `fw-v<version>` on `main`,
on GitHub's Releases page or with `gh release create`. CI builds it and attaches the files;
the Pi downloads it at its next apply. Details: [docs/spec/deployment.md](docs/spec/deployment.md).

After the merge, give the owner the release as one ready command they can paste anywhere
(it names the repository, so it works outside a clone), with the version and a one-line
note filled in:

```bash
gh release create fw-v<version> --repo angeeinstein/windtunnel-controller --target main --title "Node firmware <version>" --notes "<what changed, in one line>"
```
