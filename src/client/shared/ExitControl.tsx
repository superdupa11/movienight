import { useEffect, useRef, useState } from "react";
import { useRoom } from "./RoomContext";

const CONFIRM_TIMEOUT_MS = 4000;

type PendingAction = "leave" | "end";

/** Shared exit affordance for guests ("Leave") and the host ("End session").
 * Confirms before acting: a stray tap mid-swipe or mid-runoff shouldn't dump
 * someone out of the round or, worse, cancel it for everyone. */
export default function ExitControl({
  variant,
  confirm = true,
  className = "text-[11px] font-semibold uppercase tracking-[0.1em] text-white/45",
}: {
  variant: "guest" | "host";
  confirm?: boolean;
  className?: string;
}) {
  const { leaveRoom, resetSession } = useRoom();
  const [pending, setPending] = useState<PendingAction>();
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(timerRef.current), []);

  function run(action: PendingAction) {
    if (action === "end") resetSession();
    else leaveRoom();
  }

  function request(action: PendingAction) {
    if (!confirm) return run(action);
    clearTimeout(timerRef.current);
    setPending(action);
    timerRef.current = setTimeout(() => setPending(undefined), CONFIRM_TIMEOUT_MS);
  }

  function cancel() {
    clearTimeout(timerRef.current);
    setPending(undefined);
  }

  if (pending) {
    return (
      <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.1em]">
        <span className="text-white/60">{pending === "end" ? "End for everyone?" : "Leave round?"}</span>
        <button onClick={() => run(pending)} className="text-no">
          Yes
        </button>
        <button onClick={cancel} className="text-white/45">
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3">
      <button onClick={() => request(variant === "host" ? "end" : "leave")} className={className}>
        {variant === "host" ? "End session" : "Leave"}
      </button>
      {variant === "host" && (
        <button onClick={() => request("leave")} className={className}>
          Leave room
        </button>
      )}
    </div>
  );
}
