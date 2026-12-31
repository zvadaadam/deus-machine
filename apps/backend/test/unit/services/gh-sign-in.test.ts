// Signing this computer's GitHub CLI in and out, against a stub `gh` that
// records its arguments: the real one would change the person's sign-in.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ghAuthChanges } from "@shared/api/workspaces";
import { stopProcessGroups } from "@shared/lib/process-groups";
import {
  ghSignInStatus,
  getGhIdentity,
  ghLoginDone,
  logoutGh,
  startGhLogin,
} from "../../../src/services/gh-identity.service";
import * as streams from "../../../src/services/streams";
import { personStep } from "../../../src/services/agent/person-step";
import { forgetStepWaits, waitForStep } from "../../../src/services/agent/step-waits";
import * as gh from "../../../src/services/gh.service";

let dir: string;
const calls = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");

/** A `gh` that logs each call and answers `auth login` with `login`'s shell lines. */
function stubGh(login: string) {
  const gh = path.join(dir, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  "auth login"*) ${login} ;;
  "auth status"*) echo '{"hosts":{"github.com":[{"active":true,"login":"octo","state":"success"}]}}' ;;
esac
`
  );
  chmodSync(gh, 0o755);
}

function stubSignedOut() {
  writeFileSync(path.join(dir, "gh"), '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nexit 4\n', {
    mode: 0o755,
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "deus-gh-sign-in-"));
  vi.stubEnv("DEUS_BUNDLED_BIN_DIR", dir);
});
afterEach(() => {
  forgetStepWaits();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("GitHub CLI sign-in", () => {
  it("answers with gh's one-time code and page, from whole lines, then waits for gh", async () => {
    // Another address first, and the page's line arriving in two pieces.
    stubGh(`echo "! See https://example.com/notice" >&2
echo "! One-time code (AB12-CD34) copied to clipboard" >&2
printf "Open this URL to continue in your web browser: https://git" >&2
sleep 0.2
echo "hub.com/login/device" >&2
sleep 0.2`);
    await expect(startGhLogin()).resolves.toEqual({
      code: "AB12-CD34",
      url: "https://github.com/login/device",
    });
    await expect(ghLoginDone()).resolves.toBeUndefined();
    expect(calls()).toEqual([
      "auth login --hostname github.com --git-protocol https --web --clipboard",
    ]);
  });

  it("says why when gh gives up", async () => {
    stubGh(`echo "error connecting to github.com" >&2; exit 1`);
    await expect(startGhLogin()).rejects.toThrow(
      "GitHub sign-in did not complete: error connecting to github.com"
    );
    await expect(ghLoginDone()).rejects.toThrow("did not complete");
  });

  it("keeps the usual installation and sign-in answers on a failed check", async () => {
    const gh = path.join(dir, "gh");
    const stub = (status: string) =>
      writeFileSync(
        gh,
        `#!/bin/sh
[ "$1" = "--version" ] && exit 0
${status}
`,
        { mode: 0o755 }
      );
    writeFileSync(gh, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await getGhIdentity()).toEqual({
      isInstalled: false,
      isAuthenticated: false,
      checkFailed: true,
    });
    stub("exit 1");
    expect(await getGhIdentity()).toEqual({
      isInstalled: true,
      isAuthenticated: false,
      checkFailed: true,
    });
    stub("echo malformed");
    expect(await getGhIdentity()).toEqual({
      isInstalled: true,
      isAuthenticated: false,
      checkFailed: true,
    });
    stub("exit 4");
    expect(await ghSignInStatus()).toEqual({ isInstalled: true, isAuthenticated: false });
    stub(`echo '{"hosts":{"github.com":[{"active":true,"login":"octo","state":"error"}]}}'`);
    expect(await getGhIdentity()).toEqual({ isInstalled: true, isAuthenticated: false });
  });

  it("refreshes windows on the GitHub tool call only, never on a wait or window read", async () => {
    stubGh("true");
    const publish = vi.spyOn(streams, "publish");
    const step = { step: "github" } as const;
    const agents = { status: vi.fn() };
    await getGhIdentity();
    await personStep(step, agents, new Date().toISOString());
    expect(publish).not.toHaveBeenCalled();
    stubSignedOut();
    expect((await personStep(step, agents)).text).toContain("button");
    expect(publish).toHaveBeenCalledExactlyOnceWith(ghAuthChanges, {}, null);
  });

  async function clickGitHub() {
    const step = { step: "github" } as const;
    const send = vi.fn(async (_message: string) => {});
    const read = vi.fn((since: string) => personStep(step, { status: vi.fn() }, since));
    const click = await waitForStep({ sessionId: "chat", partId: "gh", step }, read, send);
    expect(click.done).toBe(false);
    return { read, send };
  }

  it("a confirmed window read wakes one fresh GitHub check", async () => {
    stubSignedOut();
    const { read, send } = await clickGitHub();
    stubGh("true");
    expect((await getGhIdentity()).login).toBe("octo");
    await read.mock.results.at(-1)?.value;
    expect(send).toHaveBeenCalledExactlyOnceWith("I signed in to GitHub. Carry on.");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a window's GitHub status from before logout cannot confirm a later click", async () => {
    stubGh("true");
    const signedIn = await gh.runGh(["auth", "status"], {});
    const held = Promise.withResolvers<typeof signedIn>();
    const cli = vi
      .spyOn(gh, "runGh")
      .mockResolvedValueOnce({ success: true, stdout: "" })
      .mockReturnValueOnce(held.promise);
    const window = getGhIdentity();
    await vi.waitFor(() => expect(cli).toHaveBeenCalledTimes(2));
    await logoutGh();
    stubSignedOut();
    const { read, send } = await clickGitHub();
    expect((await getGhIdentity()).isAuthenticated).toBe(false);
    held.resolve(signedIn);
    expect((await window).isAuthenticated).toBe(true);
    await read.mock.results.at(-1)?.value;
    expect(send).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("signs out the active account", async () => {
    stubGh("true");
    await logoutGh();
    expect(calls().at(-1)).toBe("auth logout --hostname github.com --user octo");
  });

  // Last: the backend's shutdown starts no group after it.
  it("stops with the backend", async () => {
    stubGh(`echo "! First copy your one-time code: AB12-CD34" >&2
echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
exec sleep 30`);
    await startGhLogin();
    stopProcessGroups();
    await expect(ghLoginDone()).rejects.toThrow("did not complete");
  });
});
