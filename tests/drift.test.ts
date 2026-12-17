import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SERVICES } from '../src/registry.js';
import { run } from '../src/run.js';
import type { Output } from '../src/runtime/output.js';
import { breaksAConstraint, buildFlagArgv } from './captured-requests.js';

const FIXTURES = process.env.GENERATE_CLIENT_FIXTURES ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');
const LIST_ITEMS_MUTATED = 3;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const UNDECLARED_KEYS = JSON.parse(
  '{"zz_undeclared": {"nested": [1, "x", null]}, "constructor": "a prototype member", "__proto__": {"polluted": true}}',
) as JsonObject;

function listObjects(value: Json): JsonObject[] {
  if (Array.isArray(value)) return value.slice(0, LIST_ITEMS_MUTATED).flatMap(listObjects);
  if (value === null || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(listObjects)];
}

/** Keys the client does not declare, and values of a type it does not expect, at every level. */
const MUTATIONS: Record<string, (payload: Json) => void> = {
  undeclared_keys: (payload) => {
    for (const object of listObjects(payload)) {
      for (const [key, item] of Object.entries(UNDECLARED_KEYS)) {
        Object.defineProperty(object, key, { value: item, enumerable: true, writable: true, configurable: true });
      }
    }
  },
  swapped_types: (payload) => {
    for (const object of listObjects(payload)) {
      for (const [key, item] of Object.entries(object)) {
        if (typeof item === 'number') object[key] = String(item);
        else if (typeof item === 'string') object[key] = 123;
        else if (Array.isArray(item)) object[key] = { items: item };
        else if (item !== null && typeof item === 'object') object[key] = [item];
      }
    }
  },
};

class Stub {
  private body = 'null';
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(this.body);
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  answers(body: string): void {
    this.body = body;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => this.server.close((e) => (e ? reject(e) : resolve())));
  }
}

async function call(argv: string[]): Promise<{ code: number; data: string; notes: string }> {
  const data: string[] = [];
  const notes: string[] = [];
  const out: Output = { data: (text) => data.push(text), note: (text) => notes.push(text) };
  const code = await run(argv, out);
  return { code, data: data.join('\n'), notes: notes.join('\n') };
}

describe('a drifted response', () => {
  const stub = new Stub();

  before(async () => {
    await stub.start();
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'tapline-cli-drift-'));
    process.env.TAPLINE_API_KEY = 'env-key';
  });
  after(async () => {
    await stub.stop();
  });

  for (const service of SERVICES) {
    for (const command of service.commands) {
      const stem = join(FIXTURES, service.specName, `${command.method}.default`);
      if (!existsSync(`${stem}.request.json`)) continue;
      const request = JSON.parse(readFileSync(`${stem}.request.json`, 'utf8')) as {
        params?: Record<string, unknown> | null;
        body?: Record<string, unknown> | null;
      };
      const given = new Map([...Object.entries(request.params ?? {}), ...Object.entries(request.body ?? {})]);
      if (breaksAConstraint(command, given)) continue;

      test(`${service.name} ${command.name} prints undeclared keys and unexpected types unchanged`, async () => {
        const argv = [service.name, command.name, ...buildFlagArgv(command, given), '--base-url', stub.url];
        stub.answers(readFileSync(`${stem}.json`, 'utf8'));
        const captured = JSON.parse((await call([...argv, '--json'])).data) as Json;
        for (const [mutation, mutate] of Object.entries(MUTATIONS)) {
          const drifted = structuredClone(captured);
          mutate(drifted);
          stub.answers(JSON.stringify(drifted));

          const printed = await call([...argv, '--json']);
          const summary = await call(argv);

          assert.equal(printed.code, 0, `${mutation}: ${printed.notes}`);
          assert.equal(printed.data, JSON.stringify(drifted, null, 2), mutation);
          assert.equal(summary.code, 0, `${mutation}: ${summary.notes}`);
        }
      });
    }
  }
});
