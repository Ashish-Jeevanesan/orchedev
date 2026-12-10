// tests/test_website_policy_links.js
// BUG-031/BUG-033: Policy links, unsigned release disclosures, and SignPath attribution checks.
// Pure static file checks, no network requests.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const assert = (cond, desc, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${desc}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${desc}${detail ? `\n         ${detail}` : ''}`);
  }
};

export function extractDownloadSection(html) {
  const startIdx = html.indexOf('id="download"');
  if (startIdx === -1) return null;
  const tagStart = html.lastIndexOf('<', startIdx);
  const endIdx = html.indexOf('</section>', startIdx);
  if (tagStart === -1 || endIdx === -1) return null;
  return html.slice(tagStart, endIdx + '</section>'.length);
}

export function stripHtmlComments(str) {
  return str.replace(/<!--[\s\S]*?-->/g, '');
}

export function checkNoPrematureSignedClaim(sectionHtml) {
  // Allow-list legitimate updater statements, scope headers, and macOS signing notes
  const allowListed = sectionHtml
    .replace(/Updates are signed(?: with OrcheDev's own (?:signing )?key)?/gi, '')
    .replace(/Auto-updater packages and their [^ ]+ signature files are signed/gi, '')
    .replace(/## What is signed/gi, '')
    .replace(/<h2>What is signed<\/h2>/gi, '')
    .replace(/before a release is signed/gi, '')
    .replace(/macOS builds are signed/gi, '');
  // Match any phrasing claiming installers are already signed
  return !/\b(?:are signed|is signed|currently signed)\b/i.test(allowListed);
}

function run() {
  console.log('\n===============================================================');
  console.log('  BUG-031/BUG-033: Policy Links and SignPath Disclosures Suite');
  console.log('===============================================================\n');

  // ── Part 1: website/index.html #download section ───────────────────────────
  console.log('[Part 1] website/index.html #download section');
  const indexHtmlPath = path.join(ROOT, 'website', 'index.html');
  assert(fs.existsSync(indexHtmlPath), 'website/index.html exists');
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

  const downloadSection = extractDownloadSection(indexHtml);
  assert(downloadSection !== null, '#download section extracted successfully');

  assert(downloadSection.includes('href="/code-signing-policy.html"'), '#download links to href="/code-signing-policy.html"');
  assert(downloadSection.includes('href="/privacy.html"'), '#download links to href="/privacy.html"');
  assert(downloadSection.includes("Windows installers aren't code-signed yet"), "#download states Windows installers aren't code-signed yet");
  assert(downloadSection.includes('Run anyway'), '#download still contains "Run anyway"');
  // BUG-039: the Mac card itself tells people to clear the quarantine flag
  const macCard = (downloadSection.match(/<article[^>]*data-os="mac"[\s\S]*?<\/article>/) || [''])[0];
  assert(macCard.includes('xattr -cr /Applications/OrcheDev.app'), '#download Mac card contains "xattr -cr /Applications/OrcheDev.app"');
  assert(macCard.includes('Open Anyway alone may not cover the bundled Node.'), '#download Mac card states "Open Anyway alone may not cover the bundled Node."');

  // Verify it does not claim installers are signed now
  assert(
    checkNoPrematureSignedClaim(downloadSection),
    '#download does not claim current installers are signed'
  );

  // ── Part 2: website/code-signing-policy.html ──────────────────────────────
  console.log('\n[Part 2] website/code-signing-policy.html content');
  const cspPath = path.join(ROOT, 'website', 'code-signing-policy.html');
  assert(fs.existsSync(cspPath), 'website/code-signing-policy.html exists');
  const cspHtml = fs.readFileSync(cspPath, 'utf8');

  const visibleCsp = stripHtmlComments(cspHtml);
  assert(!visibleCsp.includes('Free code signing provided by'), 'code-signing-policy.html does not visibly display SignPath attribution sentence');
  assert(cspHtml.includes('<!-- Free code signing provided by'), 'Attribution sentence is preserved in an HTML comment in code-signing-policy.html');
  assert(cspHtml.includes('Windows releases are <strong>not code-signed yet</strong>'), 'code-signing-policy.html states "not code-signed yet" in Status');
  assert(cspHtml.includes('href="/"'), 'Contains link back to homepage (href="/")');

  // ── Part 3: website/privacy.html ──────────────────────────────────────────
  console.log('\n[Part 3] website/privacy.html content');
  const privacyPath = path.join(ROOT, 'website', 'privacy.html');
  assert(fs.existsSync(privacyPath), 'website/privacy.html exists');
  const privacyHtml = fs.readFileSync(privacyPath, 'utf8');

  assert(privacyHtml.includes('href="/"'), 'privacy.html contains link back to homepage (href="/")');

  // ── Part 4: README.md disclosures ─────────────────────────────────────────
  console.log('\n[Part 4] README.md policy links');
  const readmePath = path.join(ROOT, 'README.md');
  assert(fs.existsSync(readmePath), 'README.md exists');
  const readme = fs.readFileSync(readmePath, 'utf8');

  assert(readme.includes('[code signing policy](CODE_SIGNING_POLICY.md)'), 'README.md links to CODE_SIGNING_POLICY.md');
  assert(readme.includes("Windows installers are currently unsigned"), 'README.md states Windows installers are currently unsigned');
  const readmeMacLine = readme.split(/\r?\n/).find((l) => l.startsWith('- **macOS:**')) || '';
  assert(readmeMacLine.includes('xattr -cr /Applications/OrcheDev.app') && readmeMacLine.includes('Open Anyway alone may not cover the bundled Node.'),
    'README.md install note for macOS has "xattr -cr" and "Open Anyway alone may not cover the bundled Node."', readmeMacLine);

  // ── Part 4b: CODE_SIGNING_POLICY.md file checks ───────────────────────────
  console.log('\n[Part 4b] CODE_SIGNING_POLICY.md content');
  const policyMdPath = path.join(ROOT, 'CODE_SIGNING_POLICY.md');
  assert(fs.existsSync(policyMdPath), 'CODE_SIGNING_POLICY.md exists');
  const policyMd = fs.readFileSync(policyMdPath, 'utf8');

  assert(policyMd.includes('Windows releases are **not code-signed yet**'), 'CODE_SIGNING_POLICY.md states "not code-signed yet" in Status');
  const visiblePolicyMd = stripHtmlComments(policyMd);
  assert(!visiblePolicyMd.includes('Free code signing provided by'), 'CODE_SIGNING_POLICY.md does not visibly display SignPath attribution sentence');
  assert(policyMd.includes('<!-- Free code signing provided by'), 'Attribution sentence is preserved in an HTML comment in CODE_SIGNING_POLICY.md');

  // ── Part 4c: Global prohibition against "application in review" & "is applying" ─
  console.log('\n[Part 4c] Global prohibition against active/pending claims');
  for (const [name, doc] of [['website/index.html', indexHtml], ['website/code-signing-policy.html', cspHtml], ['README.md', readme], ['CODE_SIGNING_POLICY.md', policyMd]]) {
    assert(!doc.includes('application in review'), `${name} contains no "application in review"`);
    assert(!doc.includes('is applying to the SignPath'), `${name} contains no "is applying to the SignPath"`);
  }

  // ── Part 4d: Check no premature signed claim outside Planned section ──────
  console.log('\n[Part 4d] Check no premature signed claim outside Planned section');
  const cspPrePlanned = cspHtml.split('<h3>Planned signing process')[0];
  const policyPrePlanned = policyMd.split('### Planned signing process')[0];
  const readmeFaq = readme.slice(readme.indexOf('**Why does Windows or macOS warn me'), readme.indexOf('## Privacy and code signing'));
  assert(checkNoPrematureSignedClaim(cspPrePlanned), 'code-signing-policy.html outside Planned contains no premature signed claim');
  assert(checkNoPrematureSignedClaim(policyPrePlanned), 'CODE_SIGNING_POLICY.md outside Planned contains no premature signed claim');
  assert(checkNoPrematureSignedClaim(readmeFaq), 'README.md FAQ contains no premature signed claim');

  // ── Part 4e: sitemap and home page footer ─────────────────────────────────
  console.log('\n[Part 4e] sitemap.xml and home page footer');
  const sitemap = fs.readFileSync(path.join(ROOT, 'website', 'sitemap.xml'), 'utf8');
  assert(sitemap.includes('<loc>https://orchedev.com/privacy.html</loc>'), 'sitemap.xml lists /privacy.html');
  assert(sitemap.includes('<loc>https://orchedev.com/code-signing-policy.html</loc>'), 'sitemap.xml lists /code-signing-policy.html');
  const homeHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const footerMatch = homeHtml.match(/<footer[\s\S]*?<\/footer>/);
  assert(!!footerMatch && footerMatch[0].includes('href="/privacy.html"'), 'home page footer links /privacy.html');
  assert(!!footerMatch && footerMatch[0].includes('href="/code-signing-policy.html"'), 'home page footer links /code-signing-policy.html');

  // ── Part 5: Negative tests (proving each check fails on missing/bad content)
  console.log('\n[Part 5] Negative tests (proving checks fail on bad fixtures)');

  // Negative 1: extractDownloadSection fails when section is missing
  assert(extractDownloadSection('<main><section id="other"></section></main>') === null,
    'extractDownloadSection returns null when id="download" is missing');

  // Negative 2: checkNoPrematureSignedClaim fails on false claim
  const badSection = '<section id="download"><p>Installers are signed by SignPath.</p></section>';
  assert(checkNoPrematureSignedClaim(badSection) === false,
    'checkNoPrematureSignedClaim detects premature "are signed" claim');

  // Negative 3: checkNoPrematureSignedClaim fails on "is signed" claim
  const badSection2 = '<section id="download"><p>The Windows binary is signed with Authenticode.</p></section>';
  assert(checkNoPrematureSignedClaim(badSection2) === false,
    'checkNoPrematureSignedClaim detects premature "is signed" claim');

  console.log(`\n===============================================================`);
  console.log(`  Tests completed: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================`);
  if (failed > 0) process.exit(1);
}

run();
