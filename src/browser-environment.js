const sharedEnvironment = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];
const platformEnvironment = {
  darwin: ['DYLD_LIBRARY_PATH'],
  linux: ['LD_LIBRARY_PATH', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'],
  win32: ['SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA'],
};

export function browserEnvironment(env = process.env, platform = process.platform) {
  return Object.fromEntries(
    [...sharedEnvironment, ...(platformEnvironment[platform] ?? [])]
      .filter((name) => env[name] !== undefined)
      .map((name) => [name, env[name]]),
  );
}

export function launchWithSafeEnvironment(chromium, options, env = process.env, platform = process.platform) {
  if (env.AGN_CHROMIUM_SANDBOX !== undefined && env.AGN_CHROMIUM_SANDBOX !== 'true') {
    throw new Error('AGN_CHROMIUM_SANDBOX must be "true" when configured');
  }
  return chromium.launch({ ...options, chromiumSandbox: true, env: browserEnvironment(env, platform) });
}
