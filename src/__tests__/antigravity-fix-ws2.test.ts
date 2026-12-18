import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { randomUUID } from 'node:crypto';

import type { CustomModel } from '../proxy';
import { runCustomModelRequest, stopCustomRequests } from '../proxy/customRequest';
import { trimContext, type GeminiBody } from '../proxy/requestOptions';
import { SubagentRoutingBridge } from '../proxy/subagentRouting';
import { stopCleanupInterval } from '../proxy/shared';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const servers: http.Server[] = [];

afterEach(async () => {
  stopCustomRequests();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

afterAll(stopCleanupInterval);

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function model(apiUrl: string): CustomModel {
  return {
    name: `models/${randomUUID()}`,
    displayName: 'ws2-stream-fixture',
    description: '',
    provider: 'deepseek',
    apiKey: 'test-key',
    externalModelName: 'deepseek-chat',
    apiUrl,
    apiFormat: 'openai',
    maxRetries: 0,
    fallbackModels: [],
  };
}

describe('WS2 proxy hot path optimizations', () => {
  it('returns candidate objects by reference when no invoke_subagent call needs rewriting', () => {
    const routing = new SubagentRoutingBridge();
    const candidate = {
      content: { role: 'model', parts: [{ text: 'plain text chunk' }] },
      finishReason: 'STOP',
    };
    const result = routing.rewriteCandidate(
      candidate,
      { scope: 'request', stable: false, requestId: 'req-1' },
      () => undefined,
    );
    expect(result).toBe(candidate);
    expect(result).toEqual(candidate);
  });

  it('trims oldest turn groups in linear time while preserving the newest group and body fields', () => {
    const contents: NonNullable<GeminiBody['contents']> = [];
    for (let i = 0; i < 60; i += 1) {
      contents.push({ role: 'user', parts: [{ text: `u${i}:` + 'x'.repeat(200) }] });
      contents.push({ role: 'model', parts: [{ text: `m${i}:` + 'x'.repeat(200) }] });
    }
    const body: GeminiBody = { model: 'fixture', contents };
    const trimmed = trimContext(body, 300, 0);
    expect(trimmed.model).toBe('fixture');
    expect(trimmed.contents).toHaveLength(2);
    expect(trimmed.contents?.[0]?.parts?.[0]?.text).toMatch(/^u59:/);
    expect(trimmed.contents?.[1]?.parts?.[0]?.text).toMatch(/^m59:/);
    expect(body.contents).toHaveLength(120);
  });

  it('parses CRLF, multiline data events, and large single-chunk streams in order', async () => {
    const upstream = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events: string[] = [];
      for (let i = 0; i < 250; i += 1) {
        events.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\r\n\r\n`);
      }
      events.push(
        'data: {"choices":[{"delta":{"content":"multi"}\r\ndata: ,"finish_reason":"stop"}]}\r\n\r\n',
      );
      events.push('data: [DONE]\r\n\r\n');
      res.end(events.join(''));
    });
    const config = model(upstream);
    const proxyUrl = await serve((_req, res) => {
      void runCustomModelRequest(
        res,
        config,
        { contents: [{ role: 'user', parts: [{ text: 'stream crlf fixture' }] }] },
        true,
        [config],
        false,
      );
    });
    const response = await fetch(`${proxyUrl}/v1/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'stream crlf fixture' }] }] }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('multi');
    expect(text).toContain('data:');
  });
});
