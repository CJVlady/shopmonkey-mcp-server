// Provider JSON may contain credentials even on ordinary reads (for example GET /webhook).
// Keep this at the response boundary: request bodies, authentication headers and write gates are unchanged.
const CREDENTIAL_FIELDS = new Set([
  'secret', 'secretkey', 'apikey', 'apikeys', 'xapikey', 'privatekey', 'privatekeys',
  'password', 'passwordhash', 'passwordsalt', 'passwd', 'passphrase',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'apitoken', 'bearertoken', 'sessiontoken',
  'credential', 'credentials', 'cookie', 'cookies', 'setcookie',
]);

function credentialField(key: string, value: unknown): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (CREDENTIAL_FIELDS.has(normalized) || normalized.endsWith('secret')) return true;
  // "authorization" is also a business record. Withhold HTTP credentials, not approval objects or status fields.
  return (normalized === 'authorization' || normalized === 'proxyauthorization')
    && typeof value === 'string' && /^\s*(?:Bearer|Basic|Token|Digest)\s+\S/i.test(value);
}

/** Copies provider JSON, omitting credential fields at every nesting level, including paging metadata. */
export function redactProviderCredentials<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => redactProviderCredentials(item)) as T;
  if (value !== null && typeof value === 'object') {
    // fromEntries preserves ordinary JSON keys such as __proto__ as own properties without invoking setters.
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => !credentialField(key, item))
      .map(([key, item]) => [key, redactProviderCredentials(item)])) as T;
  }
  return value;
}
