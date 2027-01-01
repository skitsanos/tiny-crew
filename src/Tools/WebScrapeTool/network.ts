/**
 * Private-network detection for WebScrapeTool.
 *
 * URLs usually come from a model or from a web page, so by default they must
 * not reach services that are only meant to be reachable from this machine or
 * its network (loopback, intranet, cloud metadata endpoints).
 */

import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const PRIVATE_RANGES: Array<[string, number, 'ipv4' | 'ipv6']> = [
    ['0.0.0.0', 8, 'ipv4'], // this host
    ['10.0.0.0', 8, 'ipv4'],
    ['100.64.0.0', 10, 'ipv4'], // carrier-grade NAT
    ['127.0.0.0', 8, 'ipv4'], // loopback
    ['169.254.0.0', 16, 'ipv4'], // link-local, cloud metadata
    ['172.16.0.0', 12, 'ipv4'],
    ['192.0.0.0', 24, 'ipv4'],
    ['192.168.0.0', 16, 'ipv4'],
    ['198.18.0.0', 15, 'ipv4'], // benchmarking
    ['224.0.0.0', 3, 'ipv4'], // multicast and reserved
    ['::', 127, 'ipv6'], // unspecified and loopback
    ['fc00::', 7, 'ipv6'], // unique local
    ['fe80::', 10, 'ipv6'], // link-local
    ['ff00::', 8, 'ipv6'], // multicast
];

const privateAddresses = new BlockList();
for (const [network, prefix, family] of PRIVATE_RANGES) {
    privateAddresses.addSubnet(network, prefix, family);
}

/**
 * Whether a host is a private IP address. BlockList applies the IPv4 ranges to
 * IPv4 addresses written as IPv6 (::ffff:127.0.0.1) as well.
 *
 * Always false for domain names.
 */
export function isPrivateAddress(host: string): boolean {
    const address = host.replace(/^\[|\]$/g, '');
    const version = isIP(address);
    return (
        version !== 0 &&
        privateAddresses.check(address, version === 6 ? 'ipv6' : 'ipv4')
    );
}

/**
 * Throw if a host name resolves to a private address.
 *
 * The name is resolved again when the request is made, so this does not stop an
 * attacker who controls the DNS server and changes the answer in between.
 */
export async function assertPublicHost(host: string): Promise<void> {
    const address = host.replace(/^\[|\]$/g, '');
    const addresses = await lookup(address, { all: true });
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
        throw new Error(
            `${host} is on a private network. Set allowPrivateNetworks to allow this.`,
        );
    }
}
