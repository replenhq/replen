"use client";

import { useFormStatus } from "react-dom";
import { Icon } from "./Icons";

type Props = {
  inFlightAt?: string | null;
};

export function RefreshButton({ inFlightAt }: Props) {
  const { pending } = useFormStatus();
  const inFlight = !!inFlightAt;
  const disabled = pending || inFlight;
  const label = pending ? "Starting…" : inFlight ? "Running…" : "Refresh";
  const title = inFlight
    ? `Pipeline running (started ${inFlightAt.slice(11, 16)} UTC).`
    : "Fetch new candidates, score them against your projects, write up the matches. 5–10 minutes.";
  return (
    <button type="submit" disabled={disabled} title={title} aria-busy={pending}>
      <Icon name="refresh" />
      {label}
    </button>
  );
}
