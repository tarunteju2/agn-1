const STORAGE_KEY = "agnos.apiToken";

export function readToken() {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY);
  } catch (error) {
    return null;
  }
}

export function saveToken(token) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, token);
    return true;
  } catch (error) {
    return false;
  }
}

export function clearToken() {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
    return true;
  } catch (error) {
    return false;
  }
}

export function authHeaders(token, headers) {
  return Object.assign({}, headers, { authorization: "Bearer " + token });
}

export function apiFetch(path, token, options) {
  var settings = Object.assign({}, options);
  settings.headers = authHeaders(token, settings.headers || {});
  settings.credentials = "same-origin";
  settings.cache = "no-store";
  settings.redirect = "error";
  return fetch(path, settings);
}
