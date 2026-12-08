// tests/fixtures/fake_echo_cli.js
// Fake interactive CLI for terminal clipboard and selection tests (BUG-025).
// Features:
// 1. Logs every byte it receives as hex to the file in process.env.FAKE_ECHO_LOG.
// 2. Writes \x1b[?2004h (bracketed paste mode) at start unless FAKE_ECHO_NO_BRACKET === '1'.
// 3. Writes \x1b[?1000h\x1b[?1006h (mouse tracking mode) when FAKE_ECHO_MOUSE === '1'.
// 4. Prints known lines of text for selection testing.
// 5. When it receives \x03, prints "^C-RECEIVED\r\n$ ".

import fs from 'fs';

const logFile = process.env.FAKE_ECHO_LOG || null;

function logHex(buf) {
  if (logFile) {
    try {
      const hex = Buffer.from(buf).toString('hex');
      fs.appendFileSync(logFile, hex + '\n');
    } catch (e) {}
  }
}

// Print known lines of text for selection tests
process.stdout.write("Line Alpha: The quick brown fox jumps over the lazy dog.\r\n");
process.stdout.write("Line Beta: OrcheDev AI Agent Terminal.\r\n");
process.stdout.write("Line Gamma: Final echo line.\r\n$ ");

// Enable bracketed paste unless explicitly disabled
if (process.env.FAKE_ECHO_NO_BRACKET !== '1') {
  process.stdout.write("\x1b[?2004h");
}

// Enable mouse tracking when requested
if (process.env.FAKE_ECHO_MOUSE === '1') {
  process.stdout.write("\x1b[?1000h\x1b[?1006h");
}

if (process.stdin.isTTY) {
  try { process.stdin.setRawMode(true); } catch (e) {}
}
process.stdin.resume();

process.stdin.on('data', (chunk) => {
  logHex(chunk);
  const str = chunk.toString();

  // Handle Ctrl+C (\x03)
  if (str.includes('\x03')) {
    process.stdout.write("^C-RECEIVED\r\n$ ");
    return;
  }

  // Handle on-demand mouse tracking toggle
  if (str.includes('ENABLE_MOUSE')) {
    process.stdout.write("\x1b[?1000h\x1b[?1006h\r\n$ ");
    return;
  }
  if (str.includes('DISABLE_MOUSE')) {
    process.stdout.write("\x1b[?1000l\x1b[?1006l\r\n$ ");
    return;
  }

  // Check for mouse tracking sequences (\x1b[<... or \x1b[M...)
  if (str.startsWith('\x1b[<') || str.startsWith('\x1b[M')) {
    process.stdout.write(`MOUSE-EVENT:${JSON.stringify(str)}\r\n$ `);
    return;
  }

  // Echo received input
  process.stdout.write(`ECHO:${str}\r\n$ `);
});
