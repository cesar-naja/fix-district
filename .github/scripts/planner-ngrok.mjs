export function ngrokHostname(url, host) {
  const devHostname = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ngrok-free\.(?:app|dev)$/;
  if (!devHostname.test(host ?? '') || (url !== 'https://' + host && url !== 'https://' + host + '/')) {
    throw new Error('Expected the configured HTTPS ngrok development hostname.');
  }
  return host;
}

// The warning header is public. The gateway credential stays in a host-scoped cookie.
export async function prepareNgrokBrowser(context, endpoint, host = process.env.PLANNER_NGROK_HOST) {
  if (!host) return;
  const origin = 'https://' + ngrokHostname(endpoint, host);
  await context.route(url => url.origin === origin, async route => {
    const headers = await route.request().allHeaders();
    await route.continue({ headers: { ...headers, 'ngrok-skip-browser-warning': '1' } });
  });
}
