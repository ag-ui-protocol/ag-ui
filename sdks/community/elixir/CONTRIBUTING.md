# Elixir SDK development

From `sdks/community/elixir/`, use Elixir 1.15+ and Erlang/OTP 25+ (see the supported versions in `mix.exs`).

```sh
mix deps.get
mix format --check-formatted
mix compile --warnings-as-errors
mix test
mix docs
```

Use `mix format` to format changes and ExUnit for SDK tests. See the [root contributing guide](../../../CONTRIBUTING.md) for repository-wide contribution and review procedures.
