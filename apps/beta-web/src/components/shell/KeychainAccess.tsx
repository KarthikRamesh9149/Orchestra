import { useEffect, useRef, useState } from "react";
import type { KeychainPhase } from "../../lib/desktop";

const headings = {
  request: "Protect your local workspace",
  waiting: "Waiting for macOS Keychain",
  retry: "Your workspace is still locked",
  quitting: "Finish quitting Orchestra",
};

export function KeychainAccess({ initial, onResume }: { initial: KeychainPhase; onResume: () => Promise<void> }) {
  const [phase, setPhase] = useState(initial);
  const [unavailable, setUnavailable] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, [phase, unavailable]);

  useEffect(() => {
    if (phase !== "waiting" || unavailable) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    // Observe the single native request. Polling status cannot open a prompt.
    const check = async () => {
      try {
        const status = await window.orchestra!.status();
        if (stopped) return;
        if (status.keychain === "waiting") timer = setTimeout(check, 500);
        else if (status.keychain) setPhase(status.keychain);
        else if (status.state !== "stopping") await onResume();
      } catch {
        if (!stopped) setUnavailable(true);
      }
    };
    timer = setTimeout(check, 250);
    return () => { stopped = true; clearTimeout(timer); };
  }, [phase, unavailable, onResume]);

  async function unlock() {
    setPhase("waiting");
    try { await window.orchestra!.unlockKeychain!(); }
    catch { setUnavailable(true); }
  }

  const retry = phase === "retry";
  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-5 py-10 text-[var(--text-default)]">
      <section aria-labelledby="keychain-title" className="w-full max-w-xl rounded-3xl border border-[var(--desk-rule)] bg-[var(--bg-card)] p-6 sm:p-10">
        <p className="font-mono text-xs uppercase tracking-[0.14em] text-[var(--terracotta-text)]">Orchestra Desktop</p>
        <h1 id="keychain-title" ref={title} tabIndex={-1} className="mt-4 text-2xl font-medium leading-tight sm:text-3xl">
          {unavailable ? "Orchestra couldn’t check Keychain access" : headings[phase]}
        </h1>
        <p role={retry || unavailable ? "alert" : "status"} className="mt-4 text-base leading-6">
          {unavailable ? "Quit Orchestra and reopen it under the original Mac account." :
           phase === "quitting" ? "macOS is still waiting for your response. You can decline the Keychain request. Orchestra will quit when the request ends, without opening the workspace." :
           phase === "waiting" ? "Check for a Keychain prompt from Orchestra Desktop Internal. Respond only if you recognise it. If the request expires, you can try again here." :
           retry ? "If you just approved the Keychain request, try again. If access still fails, quit and reopen Orchestra under the original Mac account. Keep the profile and its credentials together." :
           "Orchestra uses macOS Keychain to protect the credentials for this workspace. Your Mac may ask for permission when you continue."}
        </p>
        {!unavailable && (phase === "request" || retry) && (
          <button type="button" onClick={() => void unlock()} className="mt-6 inline-flex min-h-11 items-center justify-center rounded-lg bg-[var(--desk-action)] px-5 text-sm font-medium text-[var(--desk-on-action)]">
            {retry ? "Retry Keychain access" : "Continue to Keychain"}
          </button>
        )}
        {phase !== "quitting" && (
          <p className="mt-5 border-t border-[var(--desk-rule)] pt-4 text-sm leading-6 text-[var(--text-muted)]">
            Enter your Mac password only in a trusted macOS prompt. You can quit Orchestra with ⌘Q.
          </p>
        )}
      </section>
    </main>
  );
}
