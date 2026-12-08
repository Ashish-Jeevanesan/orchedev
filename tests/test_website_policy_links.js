// tests/test_website_policy_links.js
// BUG-031 verification: checks policy links and SignPath disclosures across documentation.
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

export function checkNoPrematureSignedClaim(sectionHtml) {
  // Strip the permitted pending application note before checking for false claims
  const stripped = sectionHtml.replace(
    /Windows code signing will be provided by the <a href="https:\/\/signpath\.org" rel="noopener">SignPath Foundation<\/a> \(application in review\)\. See the <a href="\/code-signing-policy\.html">code signing policy<\/a>\./g,
    ''
  );
  // Match any phrasing claiming installers are already signed
  return !/\b(?:are signed|is signed|currently signed)\b/i.test(stripped);
}

function run() {
  console.log('\n===============================================================');
  console.log('  BUG-031: Policy Links and SignPath Disclosures Suite');
  console.log('===============================================================\n');

  // ── Part 1: website/index.html #download section ───────────────────────────
  console.log('[Part 1] website/index.html #download section');
  const indexHtmlPath = path.join(ROOT, 'website', 'index.html');
  assert(fs.existsSync(indexHtmlPath), 'website/index.html exists');
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');

  const downloadSection = extractDownloadSection(indexHtml);
  assert(downloadSection !== null, '#download section extracted successfully');

  assert(downloadSection.includes('SignPath Foundation'), '#download contains "SignPath Foundation"');
  assert(downloadSection.includes('href="/code-signing-policy.html"'), '#download links to href="/code-signing-policy.html"');
  assert(downloadSection.includes('href="/privacy.html"'), '#download links to href="/privacy.html"');

  // Verify it does not claim installers are signed now
  assert(
    checkNoPrematureSignedClaim(downloadSection),
    '#download does not claim current installers are signed now (pending review noted)'
  );

  // ── Part 2: website/code-signing-policy.html ──────────────────────────────
  console.log('\n[Part 2] website/code-signing-policy.html content');
  const cspPath = path.join(ROOT, 'website', 'code-signing-policy.html');
  assert(fs.existsSync(cspPath), 'website/code-signing-policy.html exists');
  const cspHtml = fs.readFileSync(cspPath, 'utf8');

  const exactPhrase = 'Free code signing provided by SignPath.io, certificate by SignPath Foundation';
  assert(cspHtml.includes(exactPhrase), `Contains exact phrase: "${exactPhrase}"`);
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
  assert(readme.includes('SignPath Foundation'), 'README.md mentions SignPath Foundation');

  // ── Part 4b: sitemap and home page footer (BUG-031 "Tests") ─────────────────
  console.log('\n[Part 4b] sitemap.xml and home page footer');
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
