// tests/test_duration_format.js
// Task times move up a unit at each boundary: seconds -> minutes -> hours -> days.
import { formatDuration, computeElapsed, getTaskTimelineDurations } from '../public/js/task_time.js';

let passed = 0, failed = 0;
const eq = (got, want, desc) => {
  if (got === want) { passed++; console.log(`  [PASS] ${desc}: ${got}`); }
  else { failed++; console.error(`  [FAIL] ${desc}: got "${got}", want "${want}"`); }
};
const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;

console.log('\n[formatDuration] unit progression');
eq(formatDuration(0), '0.0s', 'zero');
eq(formatDuration(-5), '0.0s', 'negative is clamped');
eq(formatDuration(NaN), '0.0s', 'not a number');
eq(formatDuration(4 * S), '4.0s', 'seconds keep one decimal');
eq(formatDuration(59.9 * S), '59.9s', 'just under a minute stays in seconds');
eq(formatDuration(60 * S), '1m', 'exactly 60 s becomes 1 minute');
eq(formatDuration(601 * S), '10m 1s', '601 s (from the task list)');
eq(formatDuration(2134 * S), '35m 34s', '2134 s (from the task list)');
eq(formatDuration(59 * M + 59 * S), '59m 59s', 'just under an hour stays in minutes');
eq(formatDuration(60 * M), '1h', 'exactly 60 min becomes 1 hour');
eq(formatDuration(3822.3 * S), '1h 3m', '3822.3 s (from the task list)');
eq(formatDuration(23 * H + 59 * M + 59 * S), '23h 59m', 'just under a day stays in hours');
eq(formatDuration(24 * H), '1d', 'exactly 24 h becomes 1 day');
eq(formatDuration(2 * D + 4 * H + 30 * M), '2d 4h', 'days and hours');

console.log('\n[computeElapsed / timeline] use the same format');
const now = Date.now();
eq(computeElapsed({ state: 'COMPLETED', durationMs: 3437.8 * S }), '57m 17s', 'task card with durationMs');
eq(computeElapsed({ state: 'RUNNING', startedAt: now - 2 * H - 5 * M }, now), '2h 5m', 'running task ticks in hours');
eq(computeElapsed({ state: 'COMPLETED', startedAt: now - 10 * S, completedAt: now }), '10.0s', 'short task unchanged');
const tl = getTaskTimelineDurations({ state: 'COMPLETED', completedAt: now, stateHistory: [{ state: 'RUNNING', timestamp: now - 90 * M }, { state: 'COMPLETED', timestamp: now }] }, now);
eq(tl[0].durStr, '1h 30m', 'timeline step');
const tl2 = getTaskTimelineDurations({ state: 'COMPLETED', completedAt: now, stateHistory: [{ state: 'APPROVED', timestamp: now - 400 }, { state: 'COMPLETED', timestamp: now }] }, now);
eq(tl2[0].durStr, '400ms', 'sub-second timeline step stays in ms');

console.log('\n===============================================================');
console.log(`  DURATION FORMAT SUITE: ${passed} PASSED, ${failed} FAILED`);
console.log('===============================================================');
process.exit(failed ? 1 : 0);
