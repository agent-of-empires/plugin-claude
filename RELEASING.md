# Releasing

Releases use release-please. No PAT and no secret: `GITHUB_TOKEN` does everything.

## One-time prerequisite

Repo owner: Settings, Actions, General, Workflow permissions. Tick "Allow GitHub
Actions to create and approve pull requests"; without it release-please cannot
open its release PR. The workflow grants its own `contents` and `pull-requests`
write, but "Read and write permissions" is also recommended (plugin-omp has both).

## Flow

1. Every push to `main` refreshes one `chore(release): X.Y.Z` PR. It bumps
   `package.json` and `aoe-plugin.toml` and writes `CHANGELOG.md`.
2. GitHub creates `pull_request` workflow runs for the release PR in an
   approval-required state. A maintainer with write access must select
   **Approve workflows to run** in the merge box so the required checks
   (`Lint, type-check, test` and `Validate manifest`) run, then get code-owner
   review and merge.
3. Merging creates the `vX.Y.Z` tag and the GitHub Release.
   `release-please.yml` then calls `release.yml` in the same run. It re-runs the
   checks, refuses a tag that disagrees with `package.json` or `aoe-plugin.toml`,
   and attaches `claude-vX.Y.Z.tar.gz` (`git archive`) and its `.sha256`.

## Bootstrap

The manifest `.release-please-manifest.json` names `0.1.0`, but no `v0.1.0` tag
exists yet. Create it once, before the first release PR is merged:

```bash
gh workflow run release.yml -f tag=v0.1.0
```

## Publishing to the featured index

Not automated. Open a hand-written PR against core `plugins/featured.toml` with
the tree hash of the release (`aoe plugin hash`).

## Bumping the host pin

`tests/manifest/Cargo.toml` pins `aoe-plugin-api` by `rev` to a core release
commit. Move the `rev`, run
`cargo test --manifest-path tests/manifest/Cargo.toml`, and commit the updated
`Cargo.lock`.

## aoe_version floor

`aoe_version` is `>=1.31.0, <2.0.0` because the plugin speaks proxy protocol 2
(core #7619), primitive schema 4 and plugin API 74 (core #7705), which no
release had when it was set. Before the first release with this floor, confirm
that core v1.31.0 carries #7619 and #7705; if it does not, raise the floor to
the first release that does. The pin in `tests/aoe-pin.toml` points at core
main after both PRs (not a release commit yet): move it to the release tag's
commit then, and the parity smoke (which downloads `v<version>`) goes green.
