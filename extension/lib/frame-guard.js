// popup.html, snap.html and review.html are web-accessible so BugSnap can show them on top of
// the page you are testing. That also lets any website frame them, invisibly, under a decoy
// button (clickjacking). Inside a frame they only show and work when the frame was opened by
// BugSnap, which puts this session's key in the address (k=). Load first, in <head>.
(() => {
  if (window.top === window) return;
  const root = document.documentElement;
  root.style.visibility = 'hidden'; // hidden elements take no clicks
  const k = new URLSearchParams(location.search).get('k');
  chrome.storage.session
    .get('frameKey')
    .then(({ frameKey }) => {
      if (k && frameKey && k === frameKey) root.style.visibility = '';
      else location.replace('about:blank');
    })
    .catch(() => location.replace('about:blank'));
})();
