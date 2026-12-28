import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ngrokHostname } from './planner-ngrok.mjs';

const hostsFile = '/etc/hosts';
const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]) nonPublic.addSubnet(network, prefix);

export function tunnelHostname(value) {
  const url = new URL(value);
  if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/i.test(value) ||
      !/^[a-z0-9-]+\.trycloudflare\.com$/.test(url.hostname)) {
    throw new Error('Expected an HTTPS Cloudflare Quick Tunnel hostname.');
  }
  return url.hostname;
}

export function publishedTunnelUrl(descriptor, { sha, runId }) {
  if (!sha || !runId || descriptor?.sha !== sha || descriptor.runId !== runId || Object.hasOwn(descriptor, 'token')) {
    throw new Error('The published tunnel endpoint is invalid for this commit and run.');
  }
  return descriptor.url;
}

export async function publicAddresses(hostname, request = fetch) {
  const url = new URL('https://dns.google/resolve');
  url.search = new URLSearchParams({ name: hostname, type: 'A' });
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error('Google Public DNS request failed.');
  const answer = await response.json();
  const addresses = (answer.Answer ?? [])
    .filter(record => record.type === 1 && isIPv4(record.data) && !nonPublic.check(record.data))
    .map(record => record.data);
  if (answer.Status !== 0 || !addresses.length) throw new Error('Google Public DNS returned no usable IPv4 addresses.');
  return [...new Set(addresses)];
}

function hostsMarker(runId) {
  if (!/^\d+-\d+$/.test(runId ?? '')) throw new Error('Expected a GitHub Actions run ID and attempt.');
  return '# planner-tunnel ' + runId;
}

function systemResolves(hostname) {
  const result = spawnSync('getent', ['ahostsv4', hostname], { timeout: 3_000, encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() !== '';
}

function updateHosts(args, input) {
  const result = spawnSync('sudo', ['-n', ...args], { input, timeout: 4_000, stdio: ['pipe', 'ignore', 'ignore'] });
  if (result.status !== 0) throw new Error('Could not update the fixture runner hosts file.');
}

async function configure(url, runId) {
  const host = process.env.PLANNER_NGROK_HOST;
  const hostname = host ? ngrokHostname(url, host) : tunnelHostname(url);
  if (systemResolves(hostname)) return;
  const marker = hostsMarker(runId);
  const addresses = await publicAddresses(hostname);
  const entries = addresses.map(address => address + ' ' + hostname + ' ' + marker).join('\n');
  updateHosts(['tee', '-a', hostsFile], '\n' + entries + '\n');
  if (!systemResolves(hostname)) throw new Error('The fixture runner still cannot resolve the tunnel hostname.');
  console.log('Added a temporary DNS entry for ' + hostname + '.');
}

function clear(runId) {
  const marker = hostsMarker(runId);
  if (readFileSync(hostsFile, 'utf8').split('\n').some(line => line.endsWith(marker))) {
    updateHosts(['sed', '-i', '/' + marker + '$/d', hostsFile]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, url] = process.argv;
  const { RUN_ID: runId, HEAD_SHA: sha, ENDPOINT_FILE: descriptorFile } = process.env;
  try {
    if (command === 'ngrok-hostname') console.log(ngrokHostname(url, process.env.PLANNER_NGROK_HOST));
    else if (command === 'configure') await configure(url, runId);
    else if (command === 'configure-artifact') {
      const descriptor = JSON.parse(readFileSync(descriptorFile, 'utf8'));
      await configure(publishedTunnelUrl(descriptor, { sha, runId }), runId);
    } else if (command === 'clear') clear(runId);
    else throw new Error('Expected ngrok-hostname, configure, configure-artifact, or clear.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
