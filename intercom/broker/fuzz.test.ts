import test from "node:test";
import assert from "node:assert/strict";
import { createMessageReader, writeMessage } from "./framing.ts";
import {
  isCancellationStateValue,
  isDeliveryStateValue,
  isMessage,
  isMessageControl,
  isMessageReceipt,
  isSessionId,
  isSessionInfo,
  isSessionRegistration,
} from "./protocol.ts";

function rng(seed = 0xdecafbad) {
  let state = seed >>> 0;
  return {
    next() {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    },
    int(max: number) { return max <= 0 ? 0 : this.next() % max; },
    bool() { return (this.next() & 1) === 1; },
  };
}
const chars = ["a", " ", "\n", "é", "漢", "😀", "{", "}", "\\", "\""];
function text(random: ReturnType<typeof rng>, max = 100): string {
  let result = "";
  for (let index = 0; index < random.int(max + 1); index += 1) result += chars[random.int(chars.length)];
  return result;
}
function value(random: ReturnType<typeof rng>, depth = 0): unknown {
  if (depth >= 3) return random.bool() ? text(random, 40) : random.int(10_000);
  switch (random.int(7)) {
    case 0: return null;
    case 1: return random.bool();
    case 2: return random.int(100_000);
    case 3: return text(random, 120);
    case 4: return Array.from({ length: random.int(6) }, () => value(random, depth + 1));
    case 5: return { [text(random, 10) || "key"]: value(random, depth + 1) };
    default: return { type: text(random, 10), payload: value(random, depth + 1) };
  }
}
function frame(payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

// Random chunk boundaries are deliberately independent for every frame. This
// exercises both the zero-copy path and the reassembly path deterministically.
test("framing round-trips thousands of deterministic JSON values", () => {
  const random = rng();
  for (let index = 0; index < 2_000; index += 1) {
    const expected = value(random);
    const chunks: Buffer[] = [];
    writeMessage({ write: (chunk: Buffer) => chunks.push(chunk) } as never, expected);
    const encoded = Buffer.concat(chunks);
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const reader = createMessageReader((message) => messages.push(message), (error) => errors.push(error), 64 * 1024);
    let offset = 0;
    while (offset < encoded.length) {
      const size = Math.min(encoded.length - offset, 1 + random.int(23));
      reader(encoded.subarray(offset, offset + size));
      offset += size;
    }
    assert.deepEqual(messages, [expected]);
    assert.deepEqual(errors, []);
    assert.equal(encoded.readUInt32BE(0), encoded.length - 4);
    assert.ok(encoded.length - 4 <= 64 * 1024);
  }
});

test("framing rejects every deterministic out-of-bounds declaration before allocation", () => {
  const random = rng(0xabcdef01);
  for (let index = 0; index < 2_000; index += 1) {
    const max = 1 + random.int(512);
    const declared = max + 1 + random.int(65_000);
    const errors: Error[] = [];
    const messages: unknown[] = [];
    const reader = createMessageReader((message) => messages.push(message), (error) => errors.push(error), max);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(declared, 0);
    assert.doesNotThrow(() => reader(header));
    assert.equal(messages.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, new RegExp(`length ${declared} exceeds maximum ${max}`));
  }
});

test("framing parser errors are contained for arbitrary byte payloads", () => {
  const random = rng(0x42424242);
  for (let index = 0; index < 2_000; index += 1) {
    const payload = Buffer.alloc(random.int(256));
    for (let byte = 0; byte < payload.length; byte += 1) payload[byte] = random.int(256);
    const errors: Error[] = [];
    const reader = createMessageReader(() => undefined, (error) => errors.push(error), 512);
    assert.doesNotThrow(() => reader(frame(payload)));
    assert.ok(errors.length <= 1);
  }
});

test("protocol validators never throw for arbitrary deterministic values", () => {
  const random = rng(0x13579bdf);
  const validators: Array<(input: unknown) => boolean> = [
    isMessage,
    isMessageReceipt,
    isMessageControl,
    isSessionInfo,
    isSessionRegistration,
    isSessionId,
    isDeliveryStateValue,
    isCancellationStateValue,
  ];
  for (let index = 0; index < 6_000; index += 1) {
    const input = value(random);
    for (const validator of validators) {
      assert.doesNotThrow(() => {
        const result = validator(input);
        assert.equal(typeof result, "boolean");
      });
    }
  }
  for (const input of [undefined, null, true, 0, NaN, Symbol("x"), [], Object.create(null)]) {
    for (const validator of validators) assert.doesNotThrow(() => validator(input));
  }
});
