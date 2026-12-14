// A tiny in-browser test runner. Open tests/index.html to run everything,
// or tests/index.html?only=forearm for just the tests whose names contain it.

const tests = [];

export function test(name, fn) {
  tests.push({ name, fn });
}

export function assert(cond, msg = 'assertion failed') {
  if (!cond) throw new Error(msg);
}

export function eq(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} expected ${e}, got ${a}`);
}

export function near(actual, expected, tol, msg = '') {
  if (Math.abs(actual - expected) > tol) throw new Error(`${msg} expected ${expected}±${tol}, got ${actual}`);
}

export async function run(out) {
  let passed = 0;
  const failures = [];
  const only = new URLSearchParams(location.search).get('only');
  for (const t of only ? tests.filter((t) => t.name.includes(only)) : tests) {
    const li = document.createElement('li');
    try {
      await t.fn();
      passed++;
      li.className = 'pass';
      li.textContent = `✓ ${t.name}`;
    } catch (err) {
      failures.push({ name: t.name, error: String(err?.message || err) });
      li.className = 'fail';
      li.textContent = `✗ ${t.name} — ${err?.message || err}`;
      console.error(t.name, err);
    }
    out.appendChild(li);
  }
  const summary = { passed, failed: failures.length, failures };
  window.__testResults = summary;
  return summary;
}
