import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGUIError as IntegrationAGUIError } from "@ag-ui/core";
import { AGUIError as ClientAGUIError } from "@ag-ui/client";
import { createOmnaraApi } from "../api";

// In an install, @ag-ui/client can resolve its own copy of @ag-ui/core, apart
// from the @ag-ui/core peer this integration resolves. Each copy has its own
// AGUIError class. The Vitest aliases give both imports the same copy, so this
// mock loads a second copy of the core source (the query string makes it a
// separate module instance) and has the client throw that copy's AGUIError,
// as a client with its own core does.
vi.mock("@ag-ui/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ag-ui/client")>();
  // compat.ts defines AGUIError. Importing it (not index.ts, whose re-exports
  // would resolve to the shared modules) with a query loads a second instance.
  // The specifier is a file URL with the query set through the URL API, so a
  // space, "#" or "?" in the checkout path is percent-encoded instead of read
  // as a query or fragment, and a Windows drive path is not read as a scheme.
  const errorSource = new URL(
    "../../../../../../sdks/typescript/packages/core/src/compat.ts",
    import.meta.url,
  );
  errorSource.search = "client-copy";
  const clientCore: Pick<typeof import("@ag-ui/core"), "AGUIError"> =
    await import(/* @vite-ignore */ errorSource.href);
  return {
    ...actual,
    AGUIError: clientCore.AGUIError,
    fetchWithoutRedirects: async (
      ...args: Parameters<typeof actual.fetchWithoutRedirects>
    ): Promise<Response> => {
      try {
        return await actual.fetchWithoutRedirects(...args);
      } catch (error) {
        if (error instanceof actual.AGUIError) {
          throw new clientCore.AGUIError(error.message);
        }
        throw error;
      }
    },
  };
});

const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000002";

describe("Omnara API with a separate copy of @ag-ui/core", () => {
  let server: Server | undefined;

  afterEach(async () => {
    const s = server;
    server = undefined;
    if (!s) return;
    await new Promise<void>((resolve) => {
      s.closeAllConnections();
      s.close(() => resolve());
    });
  });

  it("loads two distinct AGUIError classes", () => {
    expect(ClientAGUIError).not.toBe(IntegrationAGUIError);
  });

  it("ends the event stream on a redirect, without retrying", async () => {
    let requests = 0;
    server = createServer((req, res) => {
      requests += 1;
      res.writeHead(307, { Location: `http://127.0.0.1:1${req.url}` });
      res.end();
    });
    const origin = await new Promise<string>((resolve) => {
      server!.listen(0, "127.0.0.1", () => {
        const { port } = server!.address() as AddressInfo;
        resolve(`http://127.0.0.1:${port}`);
      });
    });
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: origin,
    });
    // A stream that retried would never end on its own; the deadline stops
    // it so the test fails on the request count instead of timing out.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 3_000);

    let failure: unknown;
    try {
      for await (const _frame of api.stream(
        "agt_x",
        0,
        controller.signal,
        () => {},
      )) {
        // Frames are not expected from a redirecting server.
      }
    } catch (error) {
      failure = error;
    }
    clearTimeout(deadline);

    expect(requests).toBe(1);
    expect(controller.signal.aborted).toBe(false);
    expect(failure).toBeInstanceOf(ClientAGUIError);
    expect((failure as Error).message).toBe(
      `Refused a 307 redirect from ${origin}: redirects are not followed; ` +
        `configure the final URL instead`,
    );
  });
});
