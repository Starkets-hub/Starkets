/**
 * A minimal DNS server on loopback UDP for resolver tests: it answers A and AAAA questions from
 * a table, answers NXDOMAIN for unknown names, and never answers names marked `blackhole`, the
 * way a dead authoritative nameserver behaves. It records every question it receives.
 */
import { createSocket, type Socket } from 'node:dgram';
import { isIPv6 } from 'node:net';

export type DnsZone = Record<string, { a?: string[]; aaaa?: string[] } | 'blackhole'>;

export interface DnsServer {
  /** `127.0.0.1:<port>`, for `Resolver.setServers`. */
  address: string;
  /** Every question received, as `name/type`. */
  questions: string[];
  close(): Promise<void>;
}

const TYPE_A = 1;
const TYPE_AAAA = 28;

export async function startDnsServer(zone: DnsZone): Promise<DnsServer> {
  const socket: Socket = createSocket('udp4');
  const questions: string[] = [];
  socket.on('message', (query, peer) => {
    const { name, type, end } = readQuestion(query);
    questions.push(`${name}/${type === TYPE_A ? 'A' : type === TYPE_AAAA ? 'AAAA' : type}`);
    const entry = zone[name];
    if (entry === 'blackhole') return;
    const records =
      entry === undefined ? [] : type === TYPE_A ? (entry.a ?? []) : (entry.aaaa ?? []);
    socket.send(answer(query, end, type, records, entry === undefined), peer.port, peer.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${socket.address().port}`,
    questions,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

function readQuestion(query: Buffer): { name: string; type: number; end: number } {
  const labels: string[] = [];
  let at = 12;
  for (let len = query[at] ?? 0; len > 0; len = query[at] ?? 0) {
    labels.push(
      query
        .subarray(at + 1, at + 1 + len)
        .toString('ascii')
        .toLowerCase(),
    );
    at += len + 1;
  }
  const type = query.readUInt16BE(at + 1);
  // Past the root label, QTYPE and QCLASS.
  return { name: labels.join('.'), type, end: at + 5 };
}

function answer(
  query: Buffer,
  questionEnd: number,
  type: number,
  records: readonly string[],
  nxdomain: boolean,
): Buffer {
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(nxdomain ? 0x8183 : 0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records.length, 6);
  const rrs = records.map((ip) => {
    const data = type === TYPE_A ? ipv4Bytes(ip) : ipv6Bytes(ip);
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0); // the name, as a pointer to the question
    rr.writeUInt16BE(type, 2);
    rr.writeUInt16BE(1, 4); // IN
    rr.writeUInt32BE(60, 6);
    rr.writeUInt16BE(data.length, 10);
    return Buffer.concat([rr, data]);
  });
  return Buffer.concat([header, query.subarray(12, questionEnd), ...rrs]);
}

const ipv4Bytes = (ip: string) => Buffer.from(ip.split('.').map(Number));

function ipv6Bytes(ip: string): Buffer {
  if (!isIPv6(ip)) throw new Error(`not IPv6: ${ip}`);
  const [head = '', tail = ''] = ip.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => {
    out.writeUInt16BE(Number.parseInt(g, 16), i * 2);
  });
  return out;
}
