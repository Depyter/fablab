import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AdminActionHandle,
  type AdminActionRunnerDeps,
  createAdminActionRunner,
  useAdminAction,
} from "./use-admin-action";

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: toastMocks,
}));

function setup(overrides: Partial<AdminActionRunnerDeps> = {}) {
  const invalidations: Array<QueryKey | undefined> = [];
  const toastErrors: Array<string> = [];
  const toastSuccesses: Array<{
    message: string;
    description: string | undefined;
  }> = [];
  const callbackErrors: Array<unknown> = [];
  const pendingChanges: Array<number> = [];
  const run = createAdminActionRunner({
    invalidateQueries: (queryKey) => {
      invalidations.push(queryKey);
    },
    toastSuccess: (message, description) => {
      toastSuccesses.push({ message, description });
    },
    toastError: (message) => {
      toastErrors.push(message);
    },
    onPendingChange: (delta) => {
      pendingChanges.push(delta);
    },
    reportCallbackError: (error) => {
      callbackErrors.push(error);
    },
    ...overrides,
  });
  return {
    run,
    invalidations,
    toastErrors,
    toastSuccesses,
    callbackErrors,
    pendingChanges,
  };
}

describe("createAdminActionRunner", () => {
  it("ignores synchronous re-entry on the default key so the action runs once", async () => {
    const { run, pendingChanges } = setup();
    let resolveAction: (value: string) => void = () => undefined;
    const action = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveAction = resolve;
        }),
    );

    const first = run(action);
    const second = run(action);
    expect(second).toBeUndefined();
    expect(action).toHaveBeenCalledTimes(1);

    resolveAction("done");
    await expect(first).resolves.toBe("done");
    expect(action).toHaveBeenCalledTimes(1);
    expect(pendingChanges).toEqual([1, -1]);

    // The guard releases after completion, so the next call can run.
    const followUp = await run(async () => "next");
    expect(followUp).toBe("next");
  });

  it("runs concurrent calls with different action keys and drops only same-key re-entry", async () => {
    const { run, pendingChanges } = setup();
    let resolveA: (value: string) => void = () => undefined;
    let resolveB: (value: string) => void = () => undefined;
    const actionA = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveA = resolve;
        }),
    );
    const actionB = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveB = resolve;
        }),
    );

    const first = run(actionA, { actionKey: "row-a" });
    const second = run(actionB, { actionKey: "row-b" });
    const duplicate = run(actionA, { actionKey: "row-a" });

    expect(duplicate).toBeUndefined();
    expect(actionA).toHaveBeenCalledTimes(1);
    expect(actionB).toHaveBeenCalledTimes(1);
    expect(pendingChanges).toEqual([1, 1]);

    resolveA("a-done");
    resolveB("b-done");
    await expect(first).resolves.toBe("a-done");
    await expect(second).resolves.toBe("b-done");
    expect(pendingChanges).toEqual([1, 1, -1, -1]);
  });

  it("does not report a throwing onSuccess as an action failure and returns the result", async () => {
    const { run, toastErrors, callbackErrors } = setup();
    const onError = vi.fn();
    const callbackError = new Error("callback exploded");

    const result = await run(async () => "saved", {
      onError,
      onSuccess: () => {
        throw callbackError;
      },
    });

    expect(result).toBe("saved");
    expect(toastErrors).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(callbackErrors).toEqual([callbackError]);
  });

  it("still reports real action failures and invokes onError", async () => {
    const { run, toastErrors } = setup();
    const onError = vi.fn();
    const result = await run(() => Promise.reject(new Error("boom")), {
      onError,
    });
    expect(result).toBeUndefined();
    expect(toastErrors).toEqual(["boom"]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("isolates a throwing onError and still resolves undefined", async () => {
    const { run, toastErrors, callbackErrors } = setup();
    const onErrorError = new Error("onError boom");
    const onError = vi.fn(() => {
      throw onErrorError;
    });

    const result = await run(() => Promise.reject(new Error("boom")), {
      onError,
    });

    expect(result).toBeUndefined();
    expect(toastErrors).toEqual(["boom"]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(callbackErrors).toEqual([onErrorError]);
  });

  it("isolates a throwing error toast and still invokes onError", async () => {
    const toastError = new Error("toast boom");
    const { run, callbackErrors } = setup({
      toastError: () => {
        throw toastError;
      },
    });
    const onError = vi.fn();

    const result = await run(() => Promise.reject(new Error("boom")), {
      onError,
    });

    expect(result).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(callbackErrors).toEqual([toastError]);
  });

  it("isolates a throwing successMessage function and still invalidates and calls onSuccess", async () => {
    const { run, invalidations, toastErrors, callbackErrors } = setup();
    const messageError = new Error("message boom");
    const onSuccess = vi.fn();

    const result = await run(async () => "saved", {
      successMessage: () => {
        throw messageError;
      },
      invalidate: true,
      onSuccess,
    });

    expect(result).toBe("saved");
    expect(toastErrors).toEqual([]);
    expect(callbackErrors).toEqual([messageError]);
    expect(invalidations).toEqual([undefined]);
    expect(onSuccess).toHaveBeenCalledWith("saved");
  });

  it("isolates throwing successDescription, toastSuccess, and invalidation", async () => {
    const descriptionError = new Error("description boom");
    const { run, callbackErrors } = setup();
    const onSuccess = vi.fn();

    const withThrowingDescription = await run(async () => "saved", {
      successMessage: "Saved",
      successDescription: () => {
        throw descriptionError;
      },
      invalidate: true,
      onSuccess,
    });
    expect(withThrowingDescription).toBe("saved");
    expect(callbackErrors).toEqual([descriptionError]);
    expect(onSuccess).toHaveBeenCalledWith("saved");

    const toastError = new Error("toast boom");
    const invalidateError = new Error("invalidate boom");
    const { run: failingRun, callbackErrors: failingCallbackErrors } = setup({
      toastSuccess: () => {
        throw toastError;
      },
      invalidateQueries: () => {
        throw invalidateError;
      },
    });
    const secondOnSuccess = vi.fn();
    const secondResult = await failingRun(async () => "also saved", {
      successMessage: "Saved",
      invalidate: [["bookings"]],
      onSuccess: secondOnSuccess,
    });
    expect(secondResult).toBe("also saved");
    expect(failingCallbackErrors).toEqual([toastError, invalidateError]);
    expect(secondOnSuccess).toHaveBeenCalledWith("also saved");
  });

  it("does not invalidate queries by default and honors explicit opt-in", async () => {
    const { run, invalidations } = setup();

    await run(async () => "default");
    expect(invalidations).toEqual([]);

    await run(async () => "all", { invalidate: true });
    expect(invalidations).toEqual([undefined]);

    const keyA: QueryKey = ["bookings"];
    const keyB: QueryKey = ["payments", { id: "p1" }];
    await run(async () => "keys", { invalidate: [keyA, keyB] });
    expect(invalidations).toEqual([undefined, keyA, keyB]);
  });
});

class FakeDomNode {
  readonly nodeType: number;
  readonly nodeName: string;
  tagName = "";
  ownerDocument: FakeDocument | null = null;
  childNodes: Array<FakeDomNode> = [];
  firstChild: FakeDomNode | null = null;
  nextSibling: FakeDomNode | null = null;
  parentNode: FakeDomNode | null = null;
  nodeValue: string | null = null;
  textContent = "";
  style: Record<string, string> = {};

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    this.childNodes.push(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.firstChild = this.childNodes[0] ?? null;
    return child;
  }

  insertBefore(
    child: FakeDomNode,
    _reference: FakeDomNode | null,
  ): FakeDomNode {
    return this.appendChild(child);
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    this.childNodes = this.childNodes.filter((item) => item !== child);
    this.firstChild = this.childNodes[0] ?? null;
    child.parentNode = null;
    return child;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  setAttribute(): void {}
  removeAttribute(): void {}
  getAttribute(): string | null {
    return null;
  }
  hasAttribute(): boolean {
    return false;
  }
  contains(): boolean {
    return false;
  }
}

type FakeDocument = FakeDomNode & {
  activeElement: FakeDomNode | null;
  body: FakeDomNode;
  defaultView: Record<string, unknown>;
  documentElement: FakeDomNode;
  createElement: (tag: string) => FakeDomNode;
  createElementNS: (_namespace: string, tag: string) => FakeDomNode;
  createTextNode: (text: string) => FakeDomNode;
  createComment: (text: string) => FakeDomNode;
};

function createFakeDocument(): FakeDocument {
  const doc = new FakeDomNode(9, "#document") as unknown as FakeDocument;
  const createElement = (tag: string): FakeDomNode => {
    const nodeName = tag.toUpperCase();
    const node = new FakeDomNode(1, nodeName);
    node.tagName = nodeName;
    node.ownerDocument = doc;
    return node;
  };
  doc.createElement = createElement;
  doc.createElementNS = (_namespace, tag) => createElement(tag);
  doc.createTextNode = (text) => {
    const node = new FakeDomNode(3, "#text");
    node.ownerDocument = doc;
    node.nodeValue = text;
    node.textContent = text;
    return node;
  };
  doc.createComment = (text) => {
    const node = new FakeDomNode(8, "#comment");
    node.ownerDocument = doc;
    node.nodeValue = text;
    node.textContent = text;
    return node;
  };
  doc.documentElement = createElement("html");
  doc.body = createElement("body");
  doc.activeElement = doc.body;
  doc.defaultView = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    document: doc,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    HTMLIFrameElement: class HTMLIFrameElement extends FakeDomNode {
      constructor() {
        super(1, "IFRAME");
      }
    },
  };
  return doc;
}

const actEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let fakeDocument: FakeDocument;
let originalDocument: Document | undefined;
let originalWindow: (Window & typeof globalThis) | undefined;
let originalActEnvironment: boolean | undefined;

beforeAll(() => {
  originalDocument = globalThis.document;
  originalWindow = globalThis.window;
  originalActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  fakeDocument = createFakeDocument();
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: fakeDocument,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: fakeDocument.defaultView,
  });
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  if (originalDocument === undefined) {
    Reflect.deleteProperty(globalThis, "document");
  } else {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
  }
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
  if (originalActEnvironment === undefined) {
    Reflect.deleteProperty(actEnvironment, "IS_REACT_ACT_ENVIRONMENT");
  } else {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
  }
});

function HookHarness({
  onHandle,
}: {
  onHandle: (handle: AdminActionHandle) => void;
}) {
  const handle = useAdminAction();
  useEffect(() => {
    onHandle(handle);
  }, [handle, onHandle]);
  return null;
}

async function mountHook(client: QueryClient) {
  const container = fakeDocument.createElement("div");
  fakeDocument.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  let handle: AdminActionHandle | undefined;
  const onHandle = (next: AdminActionHandle) => {
    handle = next;
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(HookHarness, { onHandle }),
      ),
    );
  });
  return {
    getHandle: () => {
      if (!handle) throw new Error("hook handle not mounted");
      return handle;
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

function createTestClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
}

describe("useAdminAction hook", () => {
  it("flips pending around an action and invalidates all queries with invalidate: true", async () => {
    const client = createTestClient();
    client.setQueryData(["bookings"], "b");
    client.setQueryData(["payments"], "p");
    expect(client.getQueryState(["bookings"])?.isInvalidated).toBe(false);
    expect(client.getQueryState(["payments"])?.isInvalidated).toBe(false);
    const mounted = await mountHook(client);

    try {
      expect(mounted.getHandle().pending).toBe(false);
      let resolveAction: (value: string) => void = () => undefined;
      let pending: ReturnType<AdminActionHandle["run"]>;
      await act(async () => {
        pending = mounted.getHandle().run(
          () =>
            new Promise<string>((resolve) => {
              resolveAction = resolve;
            }),
          { invalidate: true, successMessage: "Saved" },
        );
      });
      expect(pending).toBeDefined();
      expect(mounted.getHandle().pending).toBe(true);

      await act(async () => {
        resolveAction("saved");
        await pending;
      });

      expect(mounted.getHandle().pending).toBe(false);
      expect(client.getQueryState(["bookings"])?.isInvalidated).toBe(true);
      expect(client.getQueryState(["payments"])?.isInvalidated).toBe(true);
      expect(toast.success).toHaveBeenCalledWith("Saved");
    } finally {
      await mounted.unmount();
    }
  });

  it("invalidates only the requested key with invalidate: [key]", async () => {
    const client = createTestClient();
    const paymentsKey: QueryKey = ["payments", { id: "p1" }];
    client.setQueryData(["bookings"], "b");
    client.setQueryData(paymentsKey, "p");
    const mounted = await mountHook(client);

    try {
      await act(async () => {
        await mounted.getHandle().run(async () => "done", {
          invalidate: [paymentsKey],
        });
      });
      expect(client.getQueryState(paymentsKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(["bookings"])?.isInvalidated).toBe(false);
    } finally {
      await mounted.unmount();
    }
  });

  it("runs concurrent keyed actions on one hook and keeps pending until both settle", async () => {
    const client = createTestClient();
    const mounted = await mountHook(client);

    try {
      let resolveA: (value: string) => void = () => undefined;
      let resolveB: (value: string) => void = () => undefined;
      let first: ReturnType<AdminActionHandle["run"]>;
      let second: ReturnType<AdminActionHandle["run"]>;
      let duplicate: ReturnType<AdminActionHandle["run"]>;
      let actionBCalls = 0;

      await act(async () => {
        first = mounted.getHandle().run(
          () =>
            new Promise<string>((resolve) => {
              resolveA = resolve;
            }),
          { actionKey: "row-a" },
        );
        second = mounted.getHandle().run(
          () => {
            actionBCalls += 1;
            return new Promise<string>((resolve) => {
              resolveB = resolve;
            });
          },
          { actionKey: "row-b" },
        );
        duplicate = mounted.getHandle().run(async () => "dropped", {
          actionKey: "row-a",
        });
      });

      expect(duplicate).toBeUndefined();
      expect(actionBCalls).toBe(1);
      expect(mounted.getHandle().pending).toBe(true);

      await act(async () => {
        resolveB("b-done");
        await second;
      });
      expect(mounted.getHandle().pending).toBe(true);

      await act(async () => {
        resolveA("a-done");
        await first;
      });
      expect(mounted.getHandle().pending).toBe(false);
      await expect(first).resolves.toBe("a-done");
      await expect(second).resolves.toBe("b-done");
    } finally {
      await mounted.unmount();
    }
  });

  it("gives two mounted hook instances independent latches and pending state", async () => {
    const client = createTestClient();
    const firstMounted = await mountHook(client);
    const secondMounted = await mountHook(client);

    try {
      let resolveFirst: (value: string) => void = () => undefined;
      let firstPending: ReturnType<AdminActionHandle["run"]>;
      await act(async () => {
        firstPending = firstMounted.getHandle().run(
          () =>
            new Promise<string>((resolve) => {
              resolveFirst = resolve;
            }),
          { actionKey: "shared-key" },
        );
      });

      expect(firstMounted.getHandle().pending).toBe(true);
      expect(secondMounted.getHandle().pending).toBe(false);

      let secondResult: string | undefined;
      await act(async () => {
        secondResult = await secondMounted
          .getHandle()
          .run(async () => "second", { actionKey: "shared-key" });
      });
      expect(secondResult).toBe("second");
      expect(firstMounted.getHandle().pending).toBe(true);
      expect(secondMounted.getHandle().pending).toBe(false);

      await act(async () => {
        resolveFirst("first");
        await firstPending;
      });
      expect(firstMounted.getHandle().pending).toBe(false);
      await expect(firstPending).resolves.toBe("first");
    } finally {
      await firstMounted.unmount();
      await secondMounted.unmount();
    }
  });
});
