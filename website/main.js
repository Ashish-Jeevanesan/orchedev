// OrcheDev website: latest-release download links, OS-aware primary button, small polish.
(() => {
  const REPO = 'Ashish-Jeevanesan/orchedev';
  const RELEASES = `https://github.com/${REPO}/releases/latest`;
  document.documentElement.classList.add('js');

  // ── Which installer suits this visitor? ──
  function detectOs() {
    const uaData = navigator.userAgentData;
    const platform = (uaData && uaData.platform) || navigator.platform || '';
    const ua = navigator.userAgent || '';
    if (/win/i.test(platform) || /Windows/i.test(ua)) return 'windows';
    if (/mac/i.test(platform) || /Mac OS X/i.test(ua)) {
      // iPad reports as Mac; touch support gives it away
      if (navigator.maxTouchPoints > 1) return 'other';
      return 'mac';
    }
    return 'other';
  }
  const os = detectOs();

  function setPrimary(label, href) {
    document.querySelectorAll('[data-download-primary]').forEach((a) => {
      if (href) a.href = href;
    });
    const labelEl = document.querySelector('[data-download-primary-label]');
    if (labelEl && label) labelEl.textContent = label;
  }

  if (os === 'windows') setPrimary('Download for Windows', '#download');
  else if (os === 'mac') setPrimary('Download for Mac', '#download');
  const card = document.querySelector(`.dl-card[data-os="${os}"]`);
  if (card) card.classList.add('is-recommended');

  // ── Fill in the latest release from GitHub ──
  const mb = (bytes) => `${Math.round(bytes / 1048576)} MB`;
  fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((rel) => {
      const version = String(rel.tag_name || '').replace(/^v/, '');
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const win = assets.find((a) => /\.exe$/i.test(a.name)) || assets.find((a) => /\.msi$/i.test(a.name));
      const mac = assets.find((a) => /\.dmg$/i.test(a.name));
      const set = (key, asset, base) => {
        const link = document.querySelector(`[data-asset-link="${key}"]`);
        const meta = document.querySelector(`[data-asset-meta="${key}"]`);
        if (!asset) return;
        if (link) link.href = asset.browser_download_url;
        if (meta) meta.textContent = `${base} · v${version} · ${mb(asset.size)}`;
      };
      set('windows', win, 'Windows 10 and 11 · 64-bit');
      set('mac', mac, 'Apple Silicon · macOS 11 or later');

      if (version) {
        document.querySelectorAll('[data-latest-version]').forEach((el) => { el.textContent = `Version ${version}`; });
        const label = document.querySelector('[data-version-label]');
        if (label) label.textContent = `Version ${version} · Windows and macOS`;
      }
      if (os === 'windows' && win) setPrimary(`Download for Windows`, win.browser_download_url);
      if (os === 'mac' && mac) setPrimary(`Download for Mac`, mac.browser_download_url);
    })
    .catch(() => {
      // Offline or rate-limited: the buttons still lead to the latest release page
      document.querySelectorAll('[data-asset-link]').forEach((a) => { a.href = RELEASES; });
    });

  // ── Navigation: separator only once content scrolls under it ──
  const nav = document.getElementById('nav');
  const onScroll = () => nav && nav.classList.toggle('scrolled', window.scrollY > 4);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // ── Reveal sections as they arrive (skipped entirely with reduced motion) ──
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const items = document.querySelectorAll('.reveal');
  if (reduce || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('in'));
  } else {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add('in');
          io.unobserve(e.target);
        }
      }
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    items.forEach((el) => io.observe(el));
  }

  const year = document.querySelector('[data-year]');
  if (year) year.textContent = String(new Date().getFullYear());
})();
