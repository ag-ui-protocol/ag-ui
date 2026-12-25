# Go SDK compatibility baseline

`compatibility.json` records selected public contracts captured at upstream
`87e9d964dd2f1278cd90614ffbe170ac383208f5`. The fixture also passes on upstream
`d80e95424fe96f1957c975033fc814c0752bf008` without changing its values.

`internal/parity/compatibility_test.go` checks client and codec signatures,
the complete `Event` interface, message and tool-call aliases, constructors,
request casing, metadata, encrypted content, terminal outcomes, token usage,
legacy THINKING decoding, and omission of absent optional fields. JSON
comparisons retain number tokens so rounding cannot hide wire changes.
The fixture protects these selected contracts; it does not prove compatibility
with every application or arbitrary unkeyed struct literal.

The focused checks run from `sdks/community/go`:

```sh
GOWORK=off go test ./internal/parity
GOWORK=off go test -race ./internal/parity
GOWORK=off go vet ./internal/parity
```

## Historical ToolCall source compatibility

The metadata addition in upstream commit
`ca3845c738e908879588ebab5320ecadbc6ca27a` made `types.ToolCall`
non-comparable and added a struct field. Callers using equality, map keys, or
unkeyed literals must adapt. This change predates the fixture.

The following probe runs from the repository root with both revisions available.
The parent revision compiles; the metadata revision reports a non-comparable
struct, an invalid map key type, and too few values in a struct literal.

```sh
probe_root=$(mktemp -d)
trap 'rm -rf "$probe_root"' EXIT
for revision in 19dd73e61662fd2a91c62633c226e6b95489237e ca3845c738e908879588ebab5320ecadbc6ca27a; do
	mkdir "$probe_root/$revision"
	git archive "$revision" sdks/community/go | tar -x -C "$probe_root/$revision"
	cat > "$probe_root/$revision/sdks/community/go/compatibility_probe_test.go" <<'GO'
package compatibility_test

import "github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"

var a, b types.ToolCall
var _ = a == b
var _ = map[types.ToolCall]struct{}{}
var _ = types.ToolCall{"id", types.ToolCallTypeFunction, types.FunctionCall{}}
GO
	(cd "$probe_root/$revision/sdks/community/go" && GOWORK=off go test .)
done
```
