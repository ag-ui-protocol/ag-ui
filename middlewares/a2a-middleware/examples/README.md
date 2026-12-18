# A2A Middleware example

The Dojo's A2A runtime delegates through the Python ADK orchestrator to the Finance, IT, and Buildings Management agents. The Dojo and stock orchestrator support OpenBot per-run guidance v1.

The example pins `ag-ui-adk` 0.15.0, which includes the [ADK receiver](https://github.com/ag-ui-protocol/ag-ui/pull/3510). To enable OpenBot run guidance, configure the following on the servers.

- Set `A2A_MIDDLEWARE_ORCHESTRATOR_GUIDANCE_TOKEN` to the same private service token on the Dojo and the orchestrator.
- Set `A2A_MIDDLEWARE_GUIDANCE_TOKEN` on the Dojo to a distinct caller token. The application backend sends it as a bearer credential. For an installation whose ingress restricts the Dojo to authorized callers, set `A2A_MIDDLEWARE_GUIDANCE_TRUSTED_INGRESS=true` in place of the caller token.

Keep the service token between the Dojo and the orchestrator. With a service token configured, call the orchestrator through the Dojo. The Dojo checks authority on each request, including application tool continuations. Authorized callers can supply both guidance values through the run's context. Anonymous callers receive the standing role as ordinary task input. The routing instructions and department roster apply to both.

The Dojo advertises v1 when the authenticated orchestrator reports support. Without the service token, the example uses its existing prompt behavior.
