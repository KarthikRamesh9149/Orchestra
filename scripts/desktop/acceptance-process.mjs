// Only used by the disposable, offline acceptance fixture. Main-process
// calls (including app.close) can stop responding while waiting for macOS.
export async function within(operation, ms, step) {
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(step + ' timed out')), ms);
      }),
      Promise.resolve().then(operation)
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// New Mac profiles ask for an explicit in-app action. Never automate an
// OS prompt, grant access, or retry a denial on the operator's behalf.
export async function requestFirstUnlock(page, { attended = false } = {}) {
  const button = page.getByRole('button', { name: 'Continue to Keychain', exact: true });
  const consent = page.getByRole('checkbox').first();
  await button.or(consent).first().waitFor({ timeout: 60_000 });
  if (!await button.isVisible()) return;
  if (attended) {
    console.log('Choose Continue to Keychain in Orchestra when ready. Respond to any permission request in macOS.');
    // Only the operator's arrival is outside the normal startup deadline.
    // Disappearing controls never qualify as a successful unlock.
    await button.waitFor({ state: 'hidden', timeout: 480_000 });
  } else {
    await button.click();
  }
}

export async function closeAcceptance(app, profile, executable, grace = 30_000) {
  const child = app.process();
  try {
    await within(() => app.close(), grace, 'Graceful app shutdown');
  } catch (error) {
    // Never select by app name or pid lookup. Require the original child
    // handle, executable and a unique synthetic user-data directory.
    const profiles = child.spawnargs.filter(arg => arg.startsWith('--user-data-dir='));
    if (child.spawnfile === executable &&
        /^\/private\/tmp\/orchestra-step4-acceptance-[a-zA-Z0-9]{6}$/.test(profile) &&
        profiles.length === 1 && profiles[0] === '--user-data-dir=' + profile &&
        child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      try {
        await within(() => exited, Math.min(grace, 5_000), 'Test process termination');
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await within(() => exited, Math.min(grace, 5_000), 'Test process exit');
      }
    }
    // A forced cleanup can never qualify as a passing shutdown.
    throw error;
  }
}
