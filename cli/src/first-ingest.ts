import { apiGet, apiPost } from "./api.js";
import type { Config } from "./config.js";

type Event = { id: number; kind: string; message: string };
type Status = {
  inFlight: boolean;
  runId?: number;
  candidates?: number;
  matches?: number;
  phase?: string;
  pausedReason?: string | null;
  events?: Event[];
};

type TriggerResponse = {
  ok: boolean;
  status: string;
  reason?: string;
  runId?: number;
};

const POLL_INTERVAL_MS = 2500;
const MAX_WAIT_MS = 180_000;

export async function runFirstIngest(cfg: Config): Promise<void> {
  console.log("");
  console.log("  Pulling first batch of candidates from your sources…");
  console.log("  (This takes about a minute. You can `^C` here — ingest continues server-side.)");
  console.log("");

  let triggered: TriggerResponse | null = null;
  try {
    triggered = await apiPost<TriggerResponse>(cfg, "/api/mcp/run-now", {});
  } catch (e) {
    console.log(`  · Couldn't trigger an immediate run (${(e as Error).message.slice(0, 80)}).`);
    console.log(`    The cron scheduler will catch up shortly. Open Claude Code in a tracked repo`);
    console.log(`    in a few minutes and the agent will mention any new matches.`);
    return;
  }

  if (!triggered.ok && triggered.status !== "in_flight") {
    console.log(`  · Run not started: ${triggered.reason ?? triggered.status}`);
    console.log(`    The next scheduled run will pick up the new projects.`);
    return;
  }

  let since = 0;
  let firstTick = true;
  let lastCandidates = 0;
  let startedAt = Date.now();
  let discoveredReadyAnnounced = false;

  while (true) {
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      console.log("");
      console.log("  · Ingest still going — exiting the streamer so you're not blocked.");
      console.log("    Run `npx replen progress` to keep watching, or just open Claude Code.");
      return;
    }

    let status: Status;
    try {
      status = await apiGet<Status>(cfg, "/api/mcp/status", since ? { since } : undefined);
    } catch (e) {
      console.log(`  · Lost connection to status endpoint: ${(e as Error).message.slice(0, 80)}`);
      console.log(`    Ingest still running. Open Claude Code shortly to see matches.`);
      return;
    }

    if (firstTick) {
      const phase = status.phase ?? "starting";
      console.log(`  Run #${status.runId ?? "?"} · ${status.inFlight ? `running · phase=${phase}` : "idle"}`);
      firstTick = false;
    }

    for (const ev of status.events ?? []) {
      console.log(`  ${marker(ev.kind)} ${ev.message}`);
      if (ev.id > since) since = ev.id;
      if (
        ev.kind === "fetch_done" &&
        ev.message.startsWith("Discovered pool:") &&
        !discoveredReadyAnnounced
      ) {
        discoveredReadyAnnounced = true;
      }
    }

    if (!discoveredReadyAnnounced && (status.candidates ?? 0) > lastCandidates && (status.candidates ?? 0) > 0) {
      discoveredReadyAnnounced = true;
    }
    lastCandidates = status.candidates ?? lastCandidates;

    if (!status.inFlight) {
      console.log("");
      console.log(`  ✓ Ingest complete · ${status.candidates ?? 0} candidate(s) in inventory.`);
      return;
    }

    if (discoveredReadyAnnounced) {
      console.log("");
      console.log(`  ✓ First candidates ready (${status.candidates ?? "?"} so far).`);
      console.log(`    Per-project relevance refinement continues in the background.`);
      console.log(`    Run \`npx replen progress\` later to watch, or just open Claude Code.`);
      return;
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

function marker(kind: string): string {
  switch (kind) {
    case "fetch_start":
    case "fetch_done":
      return "›";
    case "scan":
      return "·";
    case "match":
      return "✓";
    case "skip":
      return "·";
    case "error":
      return "✗";
    default:
      return "·";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
