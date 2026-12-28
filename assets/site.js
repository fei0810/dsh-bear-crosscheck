(() => {
  'use strict';

  // Progressive enhancement marker so all install panels remain readable without JS
  document.documentElement.classList.add('js-ready');

  // 1. Hero interactive proof bench ("删掉「可评估」三个字")
  const bench = document.getElementById('demo');
  const toggleBtn = document.getElementById('toggle-word-btn');
  const inlineWord = document.getElementById('toggle-word-inline');
  const noteTag = document.getElementById('note-tag');
  const noteCopy = document.getElementById('note-copy');

  const INITIAL_NOTE = '<p>原文没有直接写 25%，但用 20 除以 80，确实是 25%。稿子里也保留了这 80 个人的范围。</p>';
  const DELETED_NOTE = '<p><strong>数字没变，分母还是那 80 个人吗？</strong>原文只交代了可评估的受试者。删掉这三个字，读者可能会把 25% 理解成所有受试者中的比例。仅凭这段原文，还不能这么写。</p>';

  let isDeleted = false;
  function setDeleted(next) {
    isDeleted = Boolean(next);
    if (!bench || !toggleBtn || !noteTag || !noteCopy) return;
    bench.classList.toggle('is-deleted', isDeleted);
    toggleBtn.setAttribute('aria-pressed', String(isDeleted));
    if (inlineWord) inlineWord.setAttribute('aria-pressed', String(isDeleted));
    toggleBtn.textContent = isDeleted ? '把「可评估」放回来' : '删掉「可评估」三个字';
    noteTag.textContent = isDeleted ? '需要核实' : '旁批';
    noteCopy.innerHTML = isDeleted ? DELETED_NOTE : INITIAL_NOTE;
  }

  toggleBtn?.addEventListener('click', () => setDeleted(!isDeleted));
  inlineWord?.addEventListener('click', () => {
    setDeleted(true);
    toggleBtn?.focus();
  });

  // 2. Install client tabs with URL hash deep-link & keyboard arrow support
  const tabs = Array.from(document.querySelectorAll('[data-install]'));
  const panels = tabs
    .map((tab) => document.getElementById(tab.getAttribute('aria-controls')))
    .filter(Boolean);

  function activateInstall(key, { updateHash = false, focusTab = false } = {}) {
    const targetTab = tabs.find((t) => t.dataset.install === key) || tabs[0];
    if (!targetTab) return;
    const panelId = targetTab.getAttribute('aria-controls');
    tabs.forEach((tab) => {
      const selected = tab === targetTab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
    panels.forEach((panel) => {
      panel.hidden = panel.id !== panelId;
    });
    if (focusTab) targetTab.focus();
    if (updateHash) {
      history.replaceState(null, '', `#install-${targetTab.dataset.install}`);
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateInstall(tab.dataset.install, { updateHash: true }));
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const next = tabs[(index + step + tabs.length) % tabs.length];
      activateInstall(next.dataset.install, { updateHash: true, focusTab: true });
    });
  });

  function syncInstallFromHash() {
    const m = /^#install-(dsh|claude|codex|cursor)$/.exec(window.location.hash);
    if (m) {
      activateInstall(m[1]);
      document.getElementById('install')?.scrollIntoView({ behavior: 'auto' });
    } else {
      activateInstall('dsh');
    }
  }
  syncInstallFromHash();
  window.addEventListener('hashchange', syncInstallFromHash);

  // 3. Copy buttons with graceful fallback
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.getAttribute('data-copy'));
      if (!target) return;
      const text = (target.textContent || '').trim();
      const original = btn.textContent;
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        try {
          const range = document.createRange();
          range.selectNodeContents(target);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        } catch { /* ignore */ }
      }
      btn.textContent = ok ? '已复制' : '已选中，请手动复制';
      setTimeout(() => { btn.textContent = original; }, 2000);
    });
  });

  // 4. Native lightbox modal with focus return
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const lightboxCaption = document.getElementById('lightbox-caption');
  const lightboxClose = document.getElementById('lightbox-close');
  let lastTrigger = null;

  if (lightbox && lightboxImg && lightboxCaption) {
    document.querySelectorAll('[data-zoom]').forEach((trigger) => {
      trigger.addEventListener('click', () => {
        lastTrigger = trigger;
        const src = trigger.getAttribute('data-zoom') || '';
        const caption = trigger.getAttribute('data-caption') || '';
        const innerImg = trigger.querySelector('img');
        lightboxImg.src = src;
        lightboxImg.alt = innerImg ? innerImg.alt : caption;
        lightboxCaption.textContent = caption;
        if (typeof lightbox.showModal === 'function') {
          lightbox.showModal();
        }
      });
    });

    lightboxClose?.addEventListener('click', () => lightbox.close());
    lightbox.addEventListener('click', (event) => {
      if (event.target === lightbox) lightbox.close();
    });
    lightbox.addEventListener('close', () => {
      lastTrigger?.focus();
    });
  }
})();
