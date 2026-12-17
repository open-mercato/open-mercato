/* Screen jump list: select + prev/next + arrow keys. Works in both document and presentation mode. */
(function () {
  'use strict';
  var select = document.querySelector('.screen-jump-select');
  if (!select) return;
  var position = document.querySelector('.screen-jump-pos');
  var ids = Array.prototype.map.call(select.options, function (option) { return option.value; });

  function current() {
    var focused = document.querySelector('.screen.is-current');
    if (document.body.classList.contains('proto-focus') && focused) return focused.id;
    var best = null;
    var bestDistance = Infinity;
    document.querySelectorAll('.screen').forEach(function (screen) {
      var distance = Math.abs(screen.getBoundingClientRect().top - 80);
      if (distance < bestDistance) { bestDistance = distance; best = screen.id; }
    });
    return best;
  }

  function sync() {
    var id = current();
    if (!id) return;
    if (select.value !== id) select.value = id;
    if (position) position.textContent = (ids.indexOf(id) + 1) + ' / ' + ids.length;
  }

  function jump(id) {
    var target = document.getElementById(id);
    if (!target) return;
    if (document.body.classList.contains('proto-focus')) {
      document.querySelectorAll('.screen.is-current').forEach(function (screen) { screen.classList.remove('is-current'); });
      target.classList.add('is-current');
      window.scrollTo(0, 0);
    } else {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    if (history.replaceState) history.replaceState(null, '', '#' + id);
    sync();
  }

  function step(delta) {
    var index = ids.indexOf(current());
    var next = Math.min(ids.length - 1, Math.max(0, index + delta));
    jump(ids[next]);
  }

  select.addEventListener('change', function () { jump(select.value); });
  document.querySelectorAll('[data-jump]').forEach(function (button) {
    button.addEventListener('click', function () { step(button.getAttribute('data-jump') === 'next' ? 1 : -1); });
  });
  window.addEventListener('keydown', function (event) {
    if (event.target !== document.body) return;
    if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); step(1); }
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); step(-1); }
  });
  window.addEventListener('scroll', sync, { passive: true });
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true });
  window.addEventListener('hashchange', function () { sync(); });
  if (location.hash && document.getElementById(location.hash.slice(1))) {
    select.value = location.hash.slice(1);
  }
  sync();
})();
