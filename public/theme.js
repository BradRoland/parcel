(() => {
  const key = 'parcel.theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const preference = value => ['dark', 'light'].includes(value) ? value : 'system';
  let choice = 'system';
  try { choice = preference(localStorage.getItem(key)); } catch {}

  function apply() {
    const theme = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice;
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#111915' : '#f7f8f5';
    const control = document.getElementById('theme');
    if (control) control.value = choice;
  }

  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      choice = preference(event.newValue);
      apply();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    const control = document.getElementById('theme');
    control.value = choice;
    control.addEventListener('change', () => {
      choice = preference(control.value);
      try { localStorage.setItem(key, choice); } catch {}
      apply();
    });
  });
})();

