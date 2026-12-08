import { msToNextSlot, slotMissed } from '../server/engine/discovery-budget';
import {
  DEFAULT_MEMORY_LIMIT_BYTES,
  heapIsHigh,
  memoryIsHigh,
  memoryLimitBytes,
  peakToLog,
  PEAK_LOG_STEP_BYTES,
  RECYCLE_HEAP_FRACTION,
  RECYCLE_RSS_FRACTION,
  RSS_WATCH_FRACTION,
  RECYCLE_SLOT_HEADROOM_MS,
  shouldRecycle,
} from '../server/engine/memory';

let failures = 0;

function check(label: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${label}`);
  if (!passed) failures += 1;
}

const eligible = {
  heapUsed: 750,
  heapLimit: 1_000,
  rss: 500,
  memoryLimit: 1_000,
  refreshing: false,
  discoveryRunning: false,
  msToNextSlot: RECYCLE_SLOT_HEADROOM_MS,
};
check('recycle at the heap threshold with enough slot headroom', shouldRecycle(eligible));
check('do not recycle below the heap threshold', !shouldRecycle({ ...eligible, heapUsed: 749 }));
check('do not recycle during a sweep', !shouldRecycle({ ...eligible, refreshing: true }));
check('do not recycle during discovery', !shouldRecycle({ ...eligible, discoveryRunning: true }));
check('do not recycle too close to the next slot',
  !shouldRecycle({ ...eligible, msToNextSlot: RECYCLE_SLOT_HEADROOM_MS - 1 }));
const rssEligible = { ...eligible, heapUsed: 100, rss: 650 };
check('recycle at the RSS threshold with low heap use', shouldRecycle(rssEligible));
check('do not recycle just below the RSS threshold with low heap use',
  !shouldRecycle({ ...rssEligible, rss: 649 }));
check('do not recycle for high RSS during a sweep',
  !shouldRecycle({ ...rssEligible, refreshing: true }));
check('do not recycle for high RSS during discovery',
  !shouldRecycle({ ...rssEligible, discoveryRunning: true }));
check('do not recycle for high RSS too close to the next slot',
  !shouldRecycle({ ...rssEligible, msToNextSlot: RECYCLE_SLOT_HEADROOM_MS - 1 }));
check('heap is high at the recycle threshold', heapIsHigh(750, 1_000));
check('heap is not high below the recycle threshold', !heapIsHigh(749, 1_000));
check('memory is high at the heap threshold',
  memoryIsHigh({ heapUsed: 750, heapLimit: 1_000, rss: 0, memoryLimit: 1_000 }));
check('memory is high at the RSS threshold',
  memoryIsHigh({ heapUsed: 100, heapLimit: 1_000, rss: 650, memoryLimit: 1_000 }));
check('memory is not high below both thresholds',
  !memoryIsHigh({ heapUsed: 749, heapLimit: 1_000, rss: 649, memoryLimit: 1_000 }));
check('heap threshold is 75 percent', RECYCLE_HEAP_FRACTION === 0.75);
check('RSS recycle threshold is 65 percent', RECYCLE_RSS_FRACTION === 0.65);
check('RSS watch threshold is 70 percent', RSS_WATCH_FRACTION === 0.7);
check('default container memory limit is 512 MiB',
  DEFAULT_MEMORY_LIMIT_BYTES === 512 * 1024 * 1024);
check('slot headroom is three minutes', RECYCLE_SLOT_HEADROOM_MS === 3 * 60_000);

check('MEMORY_LIMIT_MB takes precedence over the detected container limit',
  memoryLimitBytes(600, '256') === 256 * 1024 * 1024);
check('detected container limit is used when the environment value is invalid',
  memoryLimitBytes(600, 'invalid') === 600);
check('zero container limit uses the 512 MiB fallback',
  memoryLimitBytes(0, 'invalid') === DEFAULT_MEMORY_LIMIT_BYTES);
check('unlimited container limit uses the 512 MiB fallback',
  memoryLimitBytes(2 ** 60, 'invalid') === DEFAULT_MEMORY_LIMIT_BYTES);
check('zero MEMORY_LIMIT_MB is ignored',
  memoryLimitBytes(600, '0') === 600);

const memoryLimit = 1024 * 1024 * 1024;
const firstPeak = Math.ceil(RSS_WATCH_FRACTION * memoryLimit);
const firstPeakResult = peakToLog(firstPeak, memoryLimit, 0);
check('first crossing of the RSS watch threshold logs',
  firstPeakResult.log && firstPeakResult.lastLoggedPeak === firstPeak);
const resetPeak = peakToLog(700 * 1024 * 1024, memoryLimit, firstPeakResult.lastLoggedPeak);
check('RSS below the watch threshold resets the logged peak',
  !resetPeak.log && resetPeak.lastLoggedPeak === 0);
const fifteenMbPeak = peakToLog(firstPeak + 15 * 1024 * 1024, memoryLimit, firstPeak);
check('a 15 MiB RSS increase does not log another peak',
  !fifteenMbPeak.log && fifteenMbPeak.lastLoggedPeak === firstPeak);
const sixteenMbPeak = peakToLog(firstPeak + PEAK_LOG_STEP_BYTES, memoryLimit, firstPeak);
check('a 16 MiB RSS increase logs a new peak',
  sixteenMbPeak.log && sixteenMbPeak.lastLoggedPeak === firstPeak + PEAK_LOG_STEP_BYTES);

const slotStart = Date.UTC(2026, 0, 1);
check('20 minutes remain at :10', msToNextSlot(slotStart + 10 * 60_000) === 20 * 60_000);
check('one millisecond remains before the slot', msToNextSlot(slotStart + 30 * 60_000 - 1) === 1);
check('a slot boundary advances to the following slot',
  msToNextSlot(slotStart + 30 * 60_000) === 30 * 60_000);
const slotBoundary = slotStart + 30 * 60_000;
const startedBeforeBoundary = slotBoundary - 5 * 60_000;
const finishedBeforeBoundary = slotBoundary - 60_000;
const finishedAfterBoundary = slotBoundary + 60_000;
const nowAfterBoundary = slotBoundary + 5 * 60_000;
check('slot missed when a completed sweep finishes after the boundary',
  finishedAfterBoundary > slotBoundary && slotMissed({
    status: 'completed',
    startedMs: startedBeforeBoundary,
    nowMs: nowAfterBoundary,
  }));
check('slot missed when a completed sweep finishes before the boundary',
  finishedBeforeBoundary < slotBoundary && slotMissed({
    status: 'completed',
    startedMs: startedBeforeBoundary,
    nowMs: nowAfterBoundary,
  }));
check('slot not missed when the completed sweep started after the boundary',
  !slotMissed({ status: 'completed', startedMs: slotBoundary + 60_000, nowMs: nowAfterBoundary }));
check('interrupted runs are handled separately from missed slots',
  !slotMissed({ status: 'interrupted', startedMs: startedBeforeBoundary, nowMs: nowAfterBoundary }));

if (failures) throw new Error(`${failures} memory check(s) failed`);
