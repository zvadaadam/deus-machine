import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ONBOARDING_STEPS,
  advanceOnboardingStep,
  stepIndex,
  type RecentProject,
} from "@/features/onboarding/types";
import { formatProjectPath } from "@/features/onboarding/lib/deus-import";

const mocks = vi.hoisted(() => ({
  capabilities: {
    deusCloudSignIn: true,
    nativeFolderPicker: true,
    nativeOnboarding: true,
  },
  sessionData: {
    signedIn: false,
    accountId: null as string | null,
    accountName: null as string | null,
    accountEmail: null as string | null,
    expiresAt: null as string | null,
    tokenType: null as "Bearer" | null,
    cloudUrl: "https://cloud.deusmachine.ai",
    hasPlatformKey: false,
  },
  loginPending: false,
  loginUrlListener: null as ((url: string | null) => void) | null,
  startLogin: vi.fn(),
  cancelLogin: vi.fn(async () => {}),
  recentProjects: {
    data: { projects: [] as RecentProject[] } as { projects: RecentProject[] } | undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  addRepoMutateAsync: vi.fn(),
  runtimeCall: vi.fn(),
  track: vi.fn(),
  enterOnboarding: vi.fn(async () => {}),
  exitOnboarding: vi.fn(async () => {}),
  reducedMotion: true,
}));

vi.mock("framer-motion", async (original) => {
  const actual = await original<typeof import("framer-motion")>();
  return {
    ...actual,
    useReducedMotion: () => mocks.reducedMotion,
    m: {
      ...actual.m,
      div: ({ children }: { children?: ReactElement }) => children ?? null,
    },
  };
});

vi.mock("@/platform/capabilities", () => ({
  capabilities: mocks.capabilities,
}));

vi.mock("@/platform", () => ({
  native: {
    dialog: { pickFolder: vi.fn() },
    window: {
      enterOnboarding: mocks.enterOnboarding,
      exitOnboarding: mocks.exitOnboarding,
    },
  },
}));

vi.mock("@/platform/analytics", () => ({
  track: mocks.track,
}));

vi.mock("@/platform/ws", () => ({
  getRuntimeClient: () => ({ call: mocks.runtimeCall }),
}));

vi.mock("@/shared/hooks/useDeusCloudSession", () => ({
  useDeusCloudSession: () => ({ data: mocks.sessionData }),
}));

vi.mock("@/platform/native/deus-cloud", () => ({
  startLogin: mocks.startLogin,
  cancelLogin: mocks.cancelLogin,
  onLoginUrlChanged: (cb: (url: string | null) => void) => {
    mocks.loginUrlListener = cb;
    return () => {
      if (mocks.loginUrlListener === cb) mocks.loginUrlListener = null;
    };
  },
}));

vi.mock("@/features/onboarding/api", () => ({
  useRecentProjects: () => mocks.recentProjects,
}));

vi.mock("@/features/repository/api", () => ({
  useAddRepo: () => ({ mutateAsync: mocks.addRepoMutateAsync }),
}));

vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useMutation: (options: Parameters<typeof actual.useMutation>[0]) => {
      const mutation = actual.useMutation(options);
      if (mocks.loginPending) {
        return { ...mutation, isPending: true };
      }
      return mutation;
    },
  };
});

import { CloudSignInStep } from "@/features/onboarding/ui/steps/CloudSignInStep";
import { ProjectSelectionStep } from "@/features/onboarding/ui/steps/ProjectSelectionStep";

function renderWithQuery(element: ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, element));
}

beforeEach(() => {
  mocks.capabilities.deusCloudSignIn = true;
  mocks.capabilities.nativeFolderPicker = true;
  mocks.sessionData = {
    signedIn: false,
    accountId: null,
    accountName: null,
    accountEmail: null,
    expiresAt: null,
    tokenType: null,
    cloudUrl: "https://cloud.deusmachine.ai",
    hasPlatformKey: false,
  };
  mocks.loginPending = false;
  mocks.loginUrlListener = null;
  mocks.recentProjects = {
    data: {
      projects: [
        {
          name: "deus-machine",
          path: "/Users/ada/Developer/deus-machine",
          source: "cursor",
        },
      ],
    },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  };
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("onboarding step machine and path formatting", () => {
  it("defines the 4 steps in order and clamps forward/back transitions", () => {
    expect(ONBOARDING_STEPS).toEqual(["welcome", "sign-in", "tools", "projects"]);
    expect(stepIndex("welcome")).toBe(0);
    expect(stepIndex("projects")).toBe(3);
    expect(advanceOnboardingStep("welcome", -1)).toBe("welcome");
    expect(advanceOnboardingStep("welcome", 1)).toBe("sign-in");
    expect(advanceOnboardingStep("sign-in", 1)).toBe("tools");
    expect(advanceOnboardingStep("tools", 1)).toBe("projects");
    expect(advanceOnboardingStep("projects", 1)).toBe("projects");
    expect(advanceOnboardingStep("projects", -1)).toBe("tools");
  });

  it("abbreviates home directories for scannable project cards", () => {
    expect(formatProjectPath("/Users/ada/Developer/deus-machine")).toBe("~/Developer/deus-machine");
    expect(formatProjectPath("/home/linus/src/kernel")).toBe("~/src/kernel");
    expect(formatProjectPath("/opt/repos/service")).toBe("/opt/repos/service");
  });
});

describe("CloudSignInStep", () => {
  it("requires sign-in on desktop with no Skip button when signed out", () => {
    const html = renderWithQuery(
      createElement(CloudSignInStep, { onNext: vi.fn(), onBack: vi.fn() })
    );
    expect(html).toContain("Sign in to Deus");
    expect(html).toContain(">Sign in</button>");
    expect(html).not.toContain(">Skip</button>");
    expect(html).not.toContain(">Continue</button>");
  });

  it("shows waiting state with Cancel sign-in and Copy sign-in link while pending", () => {
    mocks.loginPending = true;
    const html = renderWithQuery(
      createElement(CloudSignInStep, { onNext: vi.fn(), onBack: vi.fn() })
    );
    expect(html).toContain("Continue signing in with your browser");
    expect(html).toContain(">Cancel sign-in</button>");
    expect(html).toContain("Browser didn’t open?");
    expect(html).toContain("Copy sign-in link");
    expect(html).not.toContain(">Skip</button>");
  });

  it("shows connected account and Continue once signed in", () => {
    mocks.sessionData = {
      ...mocks.sessionData,
      signedIn: true,
      accountId: "user_123",
      accountName: "Ada Lovelace",
      accountEmail: "ada@example.com",
      tokenType: "Bearer",
    };
    const html = renderWithQuery(
      createElement(CloudSignInStep, { onNext: vi.fn(), onBack: vi.fn() })
    );
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("ada@example.com");
    expect(html).toContain(">Continue</button>");
    expect(html).not.toContain(">Sign in</button>");
  });

  it("allows continuing cleanly in browser preview when native cloud sign-in is unsupported", () => {
    mocks.capabilities.deusCloudSignIn = false;
    const html = renderWithQuery(
      createElement(CloudSignInStep, { onNext: vi.fn(), onBack: vi.fn() })
    );
    expect(html).toContain("Desktop sign-in is unavailable in browser preview");
    expect(html).toContain(">Continue</button>");
  });
});

describe("ProjectSelectionStep", () => {
  it("renders detected projects with ~/ paths, inline clone input, Browse Folder, and Skip for now", () => {
    const html = renderWithQuery(
      createElement(ProjectSelectionStep, { onBack: vi.fn(), onComplete: vi.fn() })
    );
    expect(html).toContain("Pick or clone a project");
    expect(html).toContain("deus-machine");
    expect(html).toContain("~/Developer/deus-machine");
    expect(html).toContain("Clone a repository");
    expect(html).toContain("owner/repo or https://github.com/owner/repo");
    expect(html).toContain(">Browse Folder</button>");
    expect(html).toContain(">Skip for now</button>");
  });

  it("hides Browse Folder when nativeFolderPicker is unavailable", () => {
    mocks.capabilities.nativeFolderPicker = false;
    const html = renderWithQuery(
      createElement(ProjectSelectionStep, { onBack: vi.fn(), onComplete: vi.fn() })
    );
    expect(html).not.toContain("Browse Folder");
  });

  it("renders retry state when recent projects fail to load", () => {
    mocks.recentProjects.isError = true;
    mocks.recentProjects.data = undefined;
    const html = renderWithQuery(
      createElement(ProjectSelectionStep, { onBack: vi.fn(), onComplete: vi.fn() })
    );
    expect(html).toContain("Couldn’t load recent projects");
    expect(html).toContain(">Try again</button>");
  });

  it("disables ProjectCard selection while finishing is in progress", async () => {
    mocks.recentProjects.data = {
      projects: [
        { name: "deus-machine", path: "/Users/ada/Developer/deus-machine", source: "cursor" },
        { name: "agent-server", path: "/Users/ada/Developer/agent-server", source: "vscode" },
      ],
    };

    let resolveAdd!: () => void;
    mocks.addRepoMutateAsync.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAdd = resolve;
        })
    );
    mocks.runtimeCall.mockResolvedValue({});

    const makeNode = (tag = "div") => {
      const attrs = new Map<string, string>();
      const node: Record<string, unknown> = Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        style: {},
        children: [] as unknown[],
        childNodes: [] as unknown[],
        disabled: false,
        appendChild(child: Record<string, unknown>) {
          (this.childNodes as unknown[]).push(child);
          if (child.nodeType === 1) (this.children as unknown[]).push(child);
          child.parentNode = this;
          return child;
        },
        removeChild(child: Record<string, unknown>) {
          const list = this.childNodes as unknown[];
          const idx = list.indexOf(child);
          if (idx >= 0) list.splice(idx, 1);
          const elList = this.children as unknown[];
          const elIdx = elList.indexOf(child);
          if (elIdx >= 0) elList.splice(elIdx, 1);
          child.parentNode = null;
          return child;
        },
        insertBefore(child: Record<string, unknown>) {
          return (this.appendChild as (c: Record<string, unknown>) => unknown)(child);
        },
        setAttribute(name: string, value: string) {
          attrs.set(name, value);
          if (name === "disabled") this.disabled = true;
        },
        removeAttribute(name: string) {
          attrs.delete(name);
          if (name === "disabled") this.disabled = false;
        },
        getAttribute(name: string) {
          return attrs.get(name) ?? null;
        },
      });
      return node;
    };

    const fakeDocument = Object.assign(new EventTarget(), {
      nodeType: 9,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text }),
      createComment: (text: string) => ({ nodeType: 8, nodeValue: text }),
      activeElement: null,
    });
    const container = makeNode("div");
    container.ownerDocument = fakeDocument;
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const findButtons = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
      const out: Array<Record<string, unknown>> = [];
      if (node.tagName === "BUTTON") out.push(node);
      for (const child of (node.childNodes as Array<Record<string, unknown>>) ?? []) {
        if (child.nodeType === 1) out.push(...findButtons(child));
      }
      return out;
    };
    const textContentOf = (node: Record<string, unknown>): string => {
      if (node.nodeType === 3) return String(node.nodeValue ?? "");
      if (typeof node.textContent === "string") return node.textContent;
      return ((node.childNodes as Array<Record<string, unknown>>) ?? [])
        .map(textContentOf)
        .join("");
    };
    const click = (button: Record<string, unknown>) => {
      const propsKey = Object.keys(button).find((k) => k.startsWith("__reactProps$"));
      const onClick = propsKey
        ? (button[propsKey] as { onClick?: () => void } | undefined)?.onClick
        : undefined;
      onClick?.();
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onComplete = vi.fn();
    const root = createRoot(container as unknown as Element);

    try {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            createElement(ProjectSelectionStep, { onBack: vi.fn(), onComplete })
          )
        );
      });

      const projectButtons = () =>
        findButtons(container).filter(
          (b) => (b.getAttribute as (k: string) => string | null)("aria-pressed") !== null
        );
      const primaryButton = () =>
        findButtons(container).find((b) => textContentOf(b).includes("Add & finish"));

      // Before submission, project cards are enabled and toggleable.
      expect(projectButtons()).toHaveLength(2);
      expect(projectButtons().every((b) => b.disabled === false)).toBe(true);

      await act(async () => {
        click(projectButtons()[0]);
      });
      expect(
        (projectButtons()[0].getAttribute as (k: string) => string | null)("aria-pressed")
      ).toBe("true");

      // Start submission: finishing becomes true and all ProjectCards become disabled.
      await act(async () => {
        click(primaryButton()!);
      });
      expect(projectButtons().every((b) => b.disabled === true)).toBe(true);

      // Attempting to toggle a card while finishing must not alter selection.
      await act(async () => {
        click(projectButtons()[1]);
      });
      expect(
        (projectButtons()[1].getAttribute as (k: string) => string | null)("aria-pressed")
      ).toBe("false");

      await act(async () => {
        resolveAdd();
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(projectButtons().every((b) => b.disabled === false)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("OnboardingOverlay reduced-motion transitions", () => {
  it("advances steps immediately under prefers-reduced-motion without waiting for animationend", async () => {
    let capturedWelcomeNext: (() => void) | null = null;
    let capturedSignInNext: (() => void) | null = null;
    let capturedToolsNext: (() => void) | null = null;
    let capturedProjectsBack: (() => void) | null = null;
    let capturedProjectsComplete: (() => void) | null = null;
    const renderedSteps: string[] = [];

    vi.resetModules();
    vi.doMock("@/features/onboarding/ui/steps/WelcomeStep", () => ({
      WelcomeStep: ({ onNext }: { onNext: () => void }) => {
        capturedWelcomeNext = onNext;
        renderedSteps.push("welcome");
        return null;
      },
    }));
    vi.doMock("@/features/onboarding/ui/steps/CloudSignInStep", () => ({
      CloudSignInStep: ({ onNext }: { onNext: () => void }) => {
        capturedSignInNext = onNext;
        renderedSteps.push("sign-in");
        return null;
      },
    }));
    vi.doMock("@/features/onboarding/ui/steps/AIToolsCheckStep", () => ({
      AIToolsCheckStep: ({ onNext }: { onNext: () => void }) => {
        capturedToolsNext = onNext;
        renderedSteps.push("tools");
        return null;
      },
    }));
    vi.doMock("@/features/onboarding/ui/steps/ProjectSelectionStep", () => ({
      ProjectSelectionStep: ({
        onBack,
        onComplete,
      }: {
        onBack: () => void;
        onComplete: () => void;
      }) => {
        capturedProjectsBack = onBack;
        capturedProjectsComplete = onComplete;
        renderedSteps.push("projects");
        return null;
      },
    }));

    const { OnboardingOverlay } = await import("@/features/onboarding/ui/OnboardingOverlay");

    const makeNode = (tag = "div") => {
      const node: Record<string, unknown> = Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        style: {},
        children: [] as unknown[],
        childNodes: [] as unknown[],
        appendChild(child: Record<string, unknown>) {
          (this.childNodes as unknown[]).push(child);
          child.parentNode = this;
          return child;
        },
        removeChild(child: Record<string, unknown>) {
          const list = this.childNodes as unknown[];
          const idx = list.indexOf(child);
          if (idx >= 0) list.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        insertBefore(child: Record<string, unknown>) {
          return (this.appendChild as (c: Record<string, unknown>) => unknown)(child);
        },
        setAttribute() {},
        removeAttribute() {},
      });
      return node;
    };
    const fakeDocument = Object.assign(new EventTarget(), {
      nodeType: 9,
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text }),
      createComment: (text: string) => ({ nodeType: 8, nodeValue: text }),
      activeElement: null,
    });
    const container = makeNode("div");
    container.ownerDocument = fakeDocument;

    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container as unknown as Element);

    try {
      await act(async () => {
        root.render(createElement(OnboardingOverlay));
      });
      expect(renderedSteps.at(-1)).toBe("welcome");
      expect(mocks.track).toHaveBeenCalledWith("onboarding_started");

      await act(async () => {
        capturedWelcomeNext!();
      });
      expect(renderedSteps.at(-1)).toBe("sign-in");
      expect(mocks.track).toHaveBeenCalledWith("onboarding_step_viewed", {
        step: 1,
        step_name: "sign-in",
      });

      await act(async () => {
        capturedSignInNext!();
      });
      expect(renderedSteps.at(-1)).toBe("tools");

      await act(async () => {
        capturedToolsNext!();
      });
      expect(renderedSteps.at(-1)).toBe("projects");

      await act(async () => {
        capturedProjectsBack!();
      });
      expect(renderedSteps.at(-1)).toBe("tools");

      await act(async () => {
        capturedToolsNext!();
      });
      await act(async () => {
        capturedProjectsComplete!();
      });
      expect(mocks.track).toHaveBeenCalledWith(
        "onboarding_completed",
        expect.objectContaining({ duration_ms: expect.any(Number) })
      );
    } finally {
      await act(async () => root.unmount());
      vi.doUnmock("@/features/onboarding/ui/steps/WelcomeStep");
      vi.doUnmock("@/features/onboarding/ui/steps/CloudSignInStep");
      vi.doUnmock("@/features/onboarding/ui/steps/AIToolsCheckStep");
      vi.doUnmock("@/features/onboarding/ui/steps/ProjectSelectionStep");
    }
  });
});
