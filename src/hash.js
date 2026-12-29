const enc = new TextEncoder();

// SHA-1 as hex: a fingerprint for telling texts apart, not for security.
export async function sha1(s) {
  const buf = await crypto.subtle.digest('SHA-1', enc.encode(s));
  let hex = '';
  for (const b of new Uint8Array(buf)) hex += (b < 16 ? '0' : '') + b.toString(16);
  return hex;
}
