# Releasing

Releases use release-please. No PAT and no secret: `GITHUB_TOKEN` does everything.

## One-time prerequisite

Repo owner: Settings, Actions, General, Workflow permissions. Tick "Allow GitHub
Actions to create and approve pull requests"; without it Release Please cannot
open a release PR. The preparation job specifies its own token permissions.

## Flow

Release Please opens a PR with the next version and changelog. If GitHub
requests approval to run the bot's checks, select **Approve workflows to run**
on the latest commit. Review the release PR and merge after CI passes.

Before using this workflow, enable a tag ruleset that covers stable release
tags and blocks updates and deletions without bypass, while allowing Release
Please to create tags. The publisher cannot lock a tag during publication.

A retry leaves invalid or unexpected draft assets untouched. Ask a maintainer
to inspect the draft if publication stops for this reason or if workflow files
changed on `main` after the tagged commit. A retry of an older version does not
replace a newer stable release as Latest. If a newer run supersedes a pending
publisher, retry the unpublished draft from `main`.

The merge tags the release commit and creates a draft. GitHub Actions checks
that exact commit and uploads the source archive and SHA-256 before making
it public. Retry an unpublished draft with
`gh workflow run release.yml --ref main -f tag=vX.Y.Z`. Do not move release tags
or use this workflow to change an already published release.

If Release Please fails before creating a draft, fix the failure and rerun
**Release Please** from `main` (`gh workflow run release-please.yml --ref main`).
Use `release.yml` only after a draft exists. If a tag exists but the draft
cannot be recovered, leave the tag unchanged and ask a maintainer to recover
the draft for that exact commit.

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
