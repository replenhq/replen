"use client";

import { useFormStatus } from "react-dom";
import { Icon } from "./Icons";

type Props = {
  inFlightAt?: string | null;
  demoMode?: boolean;
};

export function RefreshButton({ inFlightAt, demoMode }: Props) {
  const { pending } = useFormStatus();
  const inFlight = !!inFlightAt;
  const disabled = pending || inFlight || !!demoMode;
  const label = demoMode
    ? "Demo (read-only)"
    : pending ? "Starting…" : inFlight ? "Running…" : "Refresh";
  const title = demoMode
    ? "Refresh is disabled in the demo. Sign up to run on your own repos."
    : inFlight
      ? `Pipeline running (started ${inFlightAt.slice(11, 16)} UTC).`
      : "Fetch new candidates, score them against your projects, write up the matches. 5–10 minutes.";
  return (
    <button type="submit" disabled={disabled} title={title} aria-busy={pending}>
      <Icon name="refresh" />
      {label}
    </button>
  );
}
