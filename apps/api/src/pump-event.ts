import { Buffer } from 'node:buffer';

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const CREATE_EVENT_DISCRIMINATOR = Buffer.from([27, 114, 169, 77, 222, 235, 99, 118]);

export interface PumpCreateEvent {
  name: string;
  symbol: string;
  uri: string;
  mint: string;
  bondingCurve: string;
  user: string;
  creator: string;
  timestamp: bigint;
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  tokenTotalSupply: bigint;
  trailingDataBase64: string;
}

class BorshReader {
  private offset = 0;

  constructor(private readonly data: Buffer) {}

  private take(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.data.length) {
      throw new Error('Truncated Pump.fun CreateEvent payload');
    }
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  string(): string {
    const length = this.take(4).readUInt32LE(0);
    if (length > 16_384) throw new Error('Pump.fun event string exceeds maximum length');
    return new TextDecoder('utf-8', { fatal: true }).decode(this.take(length));
  }

  pubkey(): string {
    return encodeBase58(this.take(32));
  }

  i64(): bigint {
    return this.take(8).readBigInt64LE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64LE(0);
  }

  remaining(): Buffer {
    return this.data.subarray(this.offset);
  }
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(bytes: Buffer): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = ALPHABET[remainder] + encoded;
    value /= 58n;
  }
  return '1'.repeat(zeros) + encoded;
}

export function decodePumpCreateEvent(encoded: string): PumpCreateEvent | null {
  let data: Buffer;
  try {
    data = Buffer.from(encoded, 'base64');
  } catch {
    return null;
  }
  if (data.length < 8 || !data.subarray(0, 8).equals(CREATE_EVENT_DISCRIMINATOR)) return null;

  try {
    const reader = new BorshReader(data.subarray(8));
    const event: PumpCreateEvent = {
      name: reader.string(),
      symbol: reader.string(),
      uri: reader.string(),
      mint: reader.pubkey(),
      bondingCurve: reader.pubkey(),
      user: reader.pubkey(),
      creator: reader.pubkey(),
      timestamp: reader.i64(),
      virtualTokenReserves: reader.u64(),
      virtualSolReserves: reader.u64(),
      realTokenReserves: reader.u64(),
      tokenTotalSupply: reader.u64(),
      trailingDataBase64: reader.remaining().toString('base64')
    };
    if (!event.name || !event.symbol || !event.mint || event.timestamp <= 0n) return null;
    return event;
  } catch {
    return null;
  }
}

export function findPumpCreateEvents(
  logMessages: string[] | null | undefined,
  programId = PUMP_PROGRAM_ID
): PumpCreateEvent[] {
  if (!logMessages) return [];
  const events: PumpCreateEvent[] = [];
  const programStack: string[] = [];
  for (const rawLine of logMessages) {
    const line = rawLine.trim();
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      programStack.push(invoke[1]);
      continue;
    }
    const completion = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success|failed:.*)$/.exec(line);
    if (completion) {
      const index = programStack.lastIndexOf(completion[1]);
      if (index >= 0) programStack.length = index;
      continue;
    }
    if (programStack.at(-1) !== programId) continue;
    const match = /^Program data: ([A-Za-z0-9+/]+={0,2})$/.exec(line);
    if (!match) continue;
    const event = decodePumpCreateEvent(match[1]);
    if (event) events.push(event);
  }
  return events;
}
