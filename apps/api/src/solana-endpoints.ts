export function resolveSolanaWebSocketUrl(
  httpUrl: string,
  explicitWsUrl?: string,
  authToken?: string
): string {
  if (explicitWsUrl) return explicitWsUrl;
  const endpoint = new URL(httpUrl);
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new Error('SOLANA_RPC_HTTP_URL must use http or https');
  }
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  if (authToken) {
    const basePath = endpoint.pathname.endsWith('/') ? endpoint.pathname : `${endpoint.pathname}/`;
    endpoint.pathname = `${basePath}${encodeURIComponent(authToken)}/`;
  }
  return endpoint.toString();
}
