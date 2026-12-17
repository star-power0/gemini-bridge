(() => {
  const ICON_48 = chrome.runtime.getURL('icons/icon48.png');
  const ICON_128 = chrome.runtime.getURL('icons/icon128.png');
  let rafPending = false;

  function patchMentionIcons(root) {
    const items = root.querySelectorAll(
      '[data-item-key*="Gemini Bridge"] img, button[aria-label="Gemini Bridge"] img',
    );
    for (const img of items) {
      if (!img.getAttribute('src')) {
        img.src = ICON_48;
        img.style.borderRadius = '4px';
        img.style.objectFit = 'contain';
      }
    }
  }

  function patchConnectorCards(root) {
    const buttons = root.querySelectorAll('customize-card button.card-primary-action[aria-label="Gemini Bridge"]');
    for (const btn of buttons) {
      const card = btn.closest('customize-card');
      const wrapper = card?.querySelector('.icon-wrapper');
      if (!wrapper || wrapper.querySelector('.gb-connector-icon')) continue;
      const fallback = wrapper.querySelector('.fallback-app-icon, gem-icon');
      if (fallback) fallback.style.display = 'none';
      const img = document.createElement('img');
      img.className = 'gb-connector-icon';
      img.src = ICON_128;
      img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      img.style.cssText = 'width:40px;height:40px;border-radius:10px;object-fit:contain;display:block;';
      wrapper.appendChild(img);
    }
  }

  function applyAll() {
    rafPending = false;
    patchMentionIcons(document);
    patchConnectorCards(document);
  }

  function schedule() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(applyAll);
  }

  applyAll();
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'data-item-key', 'aria-label'],
  });
})();
