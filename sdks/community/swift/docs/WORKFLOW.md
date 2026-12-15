# Workflow quick reference

Short version of [CONTRIBUTING.md](../CONTRIBUTING.md). Run all commands from
`sdks/community/swift`.

## Daily loop

```bash
git switch main && git pull
git switch -c feature/short-name       # or fix/, refactor/, docs/
# make changes, then:
swift build
swift test
swift package plugin swiftformat
swiftlint lint
```

Open the PR with `gh pr create`; link the issue it closes and describe the
tests you ran. Do not commit directly to `main`.

## Before a PR

- [ ] `swift test` passes
- [ ] `swift package plugin swiftformat` has no changes to commit
- [ ] `swiftlint lint` is clean
- [ ] The PR title is short and describes the outcome

## Syncing an open branch

```bash
git fetch origin
git rebase origin/main
```

See [CONTRIBUTING.md](../CONTRIBUTING.md) for branch protection, review
expectations, and the hotfix procedure, and [ARCHITECTURE.md](../ARCHITECTURE.md)
for package layout and conventions.
