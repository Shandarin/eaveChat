const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

export const randomKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async value =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
