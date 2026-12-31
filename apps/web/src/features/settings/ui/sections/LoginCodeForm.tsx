import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { finishLocalSignIn, localSignIn, type LocalAgentState } from "../../lib/local-agent-login";

type Submit = (finish: () => Promise<void>) => Promise<void>;

/** Chat errors and explicit steps offer the same sign-in or the same code form. */
export function chatLogin(state: LocalAgentState, submit?: Submit) {
  const login = localSignIn(state);
  return {
    auth: login?.kind === "start" ? login.auth : undefined,
    form:
      login?.kind === "code" ? (
        <LoginCodeForm key={login.loginId} loginId={login.loginId} submit={submit} />
      ) : null,
  };
}

/** A sign-in that finishes with the code its page shows. */
export function LoginCodeForm({ loginId, submit }: { loginId: string; submit?: Submit }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!code.trim()) return;
        setBusy(true);
        const finish = () => finishLocalSignIn(loginId, code.trim());
        void (submit ? submit(finish) : finish()).finally(() => setBusy(false));
      }}
    >
      <Input
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder="Paste the code the sign-in page shows"
        className="h-8 text-xs"
      />
      <Button type="submit" variant="outline" size="xs" disabled={busy || !code.trim()}>
        Continue
      </Button>
    </form>
  );
}
