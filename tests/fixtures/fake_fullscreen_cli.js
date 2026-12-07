// tests/fixtures/fake_fullscreen_cli.js
// Fake full-screen CLI fixture that renders a box process.stdout.columns wide,
// redraws a spinner line in place, and prints "SIZE <cols>x<rows>" on start and on every resize.

function reportSize() {
  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  process.stdout.write(`\r\nSIZE ${cols}x${rows}\r\n`);
  drawBox(cols, rows);
}

function drawBox(cols, rows) {
  const c = Math.max(10, cols);
  const border = '+' + '-'.repeat(Math.max(0, c - 2)) + '+';
  process.stdout.write(`${border}\r\n`);
}

// Initial size report
reportSize();

// On SIGWINCH / resize event
process.stdout.on('resize', () => {
  reportSize();
});

// Spinner line redrawn in place
const frames = ['-', '\\', '|', '/'];
let frameIdx = 0;
const spinnerInterval = setInterval(() => {
  const frame = frames[frameIdx++ % frames.length];
  process.stdout.write(`\r[Thinking ${frame}] `);
}, 100);

// Keep alive and handle input
if (process.stdin.isTTY) {
  try {
    process.stdin.setRawMode(true);
  } catch (e) {}
}
process.stdin.resume();

process.stdin.on('data', (data) => {
  const str = data.toString();
  if (str.includes('\u0003') || str.includes('exit')) {
    clearInterval(spinnerInterval);
    process.exit(0);
  }
});

process.on('SIGTERM', () => {
  clearInterval(spinnerInterval);
  process.exit(0);
});

process.on('SIGINT', () => {
  clearInterval(spinnerInterval);
  process.exit(0);
});
