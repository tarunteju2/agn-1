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
  return chromium.launch({ ...options, env: browserEnvironment(env, platform) });
}
