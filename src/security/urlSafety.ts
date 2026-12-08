import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

type ResolvedAddress = { address: string; family: number };
type Lookup = (hostname: string) => Promise<ResolvedAddress[]>;

const blockedIpv4Addresses = new BlockList();
const blockedIpv6Addresses = new BlockList();
const blockedSubnets: Array<[string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.31.196.0', 24, 'ipv4'],
  ['192.52.193.0', 24, 'ipv4'],
  ['192.175.48.0', 24, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 96, 'ipv6'],
  ['::ffff:0:0', 96, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
  ['100::', 64, 'ipv6'],
  ['2001::', 23, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['2002::', 16, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
  ['fec0::', 10, 'ipv6'],
  ['3fff::', 20, 'ipv6'],
  ['5f00::', 16, 'ipv6'],
];
for (const [network, prefix, family] of blockedSubnets) {
  (family === 'ipv4' ? blockedIpv4Addresses : blockedIpv6Addresses).addSubnet(
    network,
    prefix,
    family,
  );
}

const DEFAULT_ALLOWED_HOSTS = [
  'api.openai.com',
  'api.anthropic.com',
  'api.siliconflow.cn',
  'api.siliconflow.com',
  'api.jina.ai',
  'api.cohere.com',
  'api.voyageai.com',
  'api.deepseek.com',
  'api.mistral.ai',
  'api.groq.com',
  'api.together.xyz',
  'api.perplexity.ai',
  'api-inference.huggingface.co',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',
  'connect.linux.do',
  'api.resend.com',
  '*.supabase.co',
  '*.openai.azure.com',
  '*.upstash.io',
  '*.upstash.com',
];

export type UrlSafetyOptions = {
  lookup?: Lookup;
  allowedHosts?: string[];
  allowQuery?: boolean;
};

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const blockedAddresses = family === 4 ? blockedIpv4Addresses : blockedIpv6Addresses;
  return !blockedAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function hostIsAllowed(hostname: string, allowedHosts: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const candidate = entry.trim().toLowerCase().replace(/\.$/, '');
    const wildcard = candidate.startsWith('*.');
    const allowed = wildcard ? candidate.slice(2) : candidate;
    if (!allowed) return false;
    return wildcard ? host.endsWith(`.${allowed}`) : host === allowed;
  });
}

/**
 * Validate a BYOK provider URL before accepting it into request-scoped config.
 * Restrict destinations to known providers or an explicit deployment allowlist,
 * then reject DNS answers containing any non-public address.
 */
export async function resolveOutboundProviderUrl(
  value: string,
  options: UrlSafetyOptions = {},
): Promise<{ url: URL; hostname: string; addresses: ResolvedAddress[] }> {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid request URL');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowedHosts = [
    ...DEFAULT_ALLOWED_HOSTS,
    ...(options.allowedHosts ??
      (process.env.ACE_ALLOWED_PROVIDER_HOSTS ?? '').split(',').filter(Boolean)),
  ];
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== '443') ||
    (!options.allowQuery && parsed.search) ||
    parsed.hash ||
    isIP(hostname) !== 0 ||
    !hostIsAllowed(hostname, allowedHosts)
  ) {
    throw new Error('Invalid request URL');
  }
  const lookup =
    options.lookup ?? (async (host: string) => dnsLookup(host, { all: true, verbatim: true }));
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new Error('Invalid request URL');
  }
  if (
    addresses.length === 0 ||
    addresses.some(({ address, family }) => !isPublicAddress(address) || isIP(address) !== family)
  ) {
    throw new Error('Invalid request URL');
  }
  return { url: parsed, hostname, addresses };
}

export async function validateOutboundProviderUrl(
  value: string,
  options: UrlSafetyOptions = {},
): Promise<string> {
  await resolveOutboundProviderUrl(value, options);
  return value;
}
