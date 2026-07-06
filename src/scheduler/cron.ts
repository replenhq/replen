import cron from "node-cron";
import { runPipeline } from "./run-once";
import { archiveOldHiddenForAllUsers } from "./aging";
import { prunePipelineEvents, pruneOldCandidates } from "./events";
import { reapUnsharedCapabilities } from "../catalogue/builder";
import { runPricingScrape } from "../pricing/scrape";
import { runAnnouncementScrape } from "../announcements/scrape";
import { runEolSync } from "../announcements/deadlines";
import { processCriticalAlerts } from "../brief/alerts";
import { runWeeklyBriefs } from "../brief/weekly";

const schedule = process.env.DIGEST_CRON ?? "0 6 * * *";
const agingSchedule = process.env.DIGEST_AGING_CRON ?? "30 3 * * *";
const pricingSchedule = process.env.REPLEN_PRICING_CRON ?? "15 4 * * *";
const announceSchedule = process.env.REPLEN_ANNOUNCE_CRON ?? "0 5 * * *";
const briefSchedule = process.env.REPLEN_BRIEF_CRON ?? "0 7 * * 1,4";

console.log(`[cron] scheduled: pipeline=${schedule}  aging=${agingSchedule}  pricing=${pricingSchedule}  announce=${announceSchedule}  brief=${briefSchedule}`);

let pipelineRunning = false;
async function runPipelineGuarded(trigger: string): Promise<void> {
  if (pipelineRunning) {
    console.warn(`[cron] pipeline still running; skipping ${trigger}`);
    return;
  }
  pipelineRunning = true;
  try {
    await runPipeline();
  } catch (e) {
    console.error(`[cron] pipeline error (${trigger})`, e);
  } finally {
    pipelineRunning = false;
  }
}

cron.schedule(schedule, async () => {
  console.log("[cron] tick - running pipeline");
  await runPipelineGuarded("cron tick");
});

cron.schedule(agingSchedule, async () => {
  console.log("[cron] tick - archive aging hidden matches");
  try {
    const result = await archiveOldHiddenForAllUsers(90);
    const prunedEvents = await prunePipelineEvents(30);
    const prunedCandidates = await pruneOldCandidates();
    const reapedCaps = await reapUnsharedCapabilities();
    console.log(`[cron] aging done: ${result.archived} archived across ${result.users} users; pruned ${prunedEvents} old pipeline events, ${prunedCandidates} old candidates, reaped ${reapedCaps} unshared capabilities`);
  } catch (e) {
    console.error("[cron] aging error", e);
  }
});

cron.schedule(pricingSchedule, async () => {
  console.log("[cron] tick - pricing watch scrape");
  try {
    await runPricingScrape();
  } catch (e) {
    console.error("[cron] pricing scrape error", e);
  }
});

cron.schedule(announceSchedule, async () => {
  console.log("[cron] tick - announcement poll");
  try {
    await runAnnouncementScrape();
  } catch (e) {
    console.error("[cron] announcement poll error", e);
  }
  try {
    await runEolSync();
  } catch (e) {
    console.error("[cron] eol sync error", e);
  }
  try {
    await processCriticalAlerts();
  } catch (e) {
    console.error("[cron] critical alerts error", e);
  }
});

cron.schedule(briefSchedule, async () => {
  console.log("[cron] tick - weekly brief");
  try {
    await runWeeklyBriefs();
  } catch (e) {
    console.error("[cron] weekly brief error", e);
  }
});

if (process.env.RUN_ON_BOOT === "1") {
  void runPipelineGuarded("boot");
}

setInterval(() => {}, 1 << 30);
