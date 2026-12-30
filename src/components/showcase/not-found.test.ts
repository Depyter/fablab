import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NestedNotFoundComponent, NotFoundComponent } from "./not-found";

const routerMocks = vi.hoisted(() => {
  class ConvexQueryClientMock {
    hashFn() {
      return () => "hash";
    }
    queryFn() {
      return () => Promise.resolve(undefined);
    }
    connect() {}
  }
  return {
    createRouter: vi.fn((options: Record<string, unknown>) => ({ options })),
    ConvexQueryClient: ConvexQueryClientMock,
  };
});

vi.mock("@tanstack/react-router", () => ({
  createRouter: routerMocks.createRouter,
  useRouter: vi.fn(),
}));
vi.mock("@convex-dev/react-query", () => ({
  ConvexQueryClient: routerMocks.ConvexQueryClient,
}));
vi.mock("@tanstack/react-router-ssr-query", () => ({
  setupRouterSsrQueryIntegration: vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({
  getGlobalStartContext: () => undefined,
}));
vi.mock("@/routeTree.gen", () => ({ routeTree: {} }));

describe("404 components", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    routerMocks.createRouter.mockClear();
  });

  it("root NotFoundComponent owns the page's main landmark", () => {
    const html = renderToStaticMarkup(createElement(NotFoundComponent));
    expect(html).toContain('<main id="main-content"');
    expect(html).toContain("min-h-svh");
    expect(html).toContain("Page not found");
  });

  it("NestedNotFoundComponent is landmark-free for embedding inside shells", () => {
    const html = renderToStaticMarkup(createElement(NestedNotFoundComponent));
    expect(html).not.toContain("<main");
    expect(html).not.toContain('id="main-content"');
    expect(html).not.toContain("min-h-svh");
    expect(html).toContain("Page not found");
    expect(html).toContain("Back to home");
  });

  it("composes NestedNotFoundComponent inside a shell with exactly one main landmark", () => {
    const markup = renderToStaticMarkup(
      createElement(
        "main",
        { id: "main-content" },
        createElement(NestedNotFoundComponent),
      ),
    );
    expect(markup.match(/<main\b/g)?.length).toBe(1);
    expect(markup.match(/id="main-content"/g)?.length).toBe(1);
    expect(markup).toContain("Page not found");
  });

  it("wires the router's default not-found component to NestedNotFoundComponent", async () => {
    vi.stubEnv("VITE_CONVEX_URL", "https://example.invalid");
    const { getRouter } = await import("@/router");

    const router = getRouter();

    expect(routerMocks.createRouter).toHaveBeenCalledTimes(1);
    expect(routerMocks.createRouter.mock.calls[0]?.[0]).toMatchObject({
      defaultNotFoundComponent: NestedNotFoundComponent,
    });
    expect(router.options.defaultNotFoundComponent).toBe(
      NestedNotFoundComponent,
    );
  });
});
