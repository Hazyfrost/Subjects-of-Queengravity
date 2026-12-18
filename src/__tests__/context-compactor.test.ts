/**
 * Contract UI v3.6 §1 — 4-Layer Context Compactor & Anti-Stutter Engine tests.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import * as http from 'node:http';
import type * as cp from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COMPACTED_CONTEXT_SECTIONS,
  DEFAULT_COMPACT_RETURN_MAX_TOKENS,
  DEFAULT_CONTEXT_COMPACTION_CONFIG,
  DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS,
  DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS,
  buildCompactReturnDirective,
  compactMessagesIfNeeded,
  createDefaultCompactionConfig,
  estimateTokens,
  foldMessageToolOutputs,
  foldToolOutput,
  isRawStreamJsonChunk,
  normalizeCompactionConfig,
  sanitizeHistoryLogLine,
  sanitizeZeroBodyPayload,
  type ContextMessage,
} from '../hub/contextCompactor';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import {
  buildSegmentContinuationPrompt,
  createStreamJsonAccumulator,
  extractSegmentSummary,
  foldInboundCliPrompt,
  planCliSegments,
  runCliSubagentTask,
  type CliSubagentResult,
  type CliSubagentTaskOptions,
} from '../hub/drivers/cliSubagent';
import { loadHubConfigs, normalizeCompactionConfig as normalizeConfigFromConfig } from '../hub/config';
import { HubStateStore } from '../hub/stateStore';
import { TaskManager } from '../hub/taskManager';
import { QuotaManager } from '../hub/quota';
import { createHubRuntime } from '../hub/index';
import { REQUIRED_BUILD_FILES } from '../../scripts/deploy.mjs';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-compactor-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function makeProvider(id = 'alpha', extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: 'https://alpha.invalid/v1',
    api_key_ref: `env:${id.toUpperCase()}_KEY`,
    models: [{ id: 'alpha-model', context_window: 100000 }],
    ...extra,
  };
}

function makeModel(id = 'alpha-model'): ProviderModelSpec {
  return { id, context_window: 100000 };
}

function repeatedMessage(role: string, content: string, extra: Partial<ContextMessage> = {}): ContextMessage {
  return { role, content, ...extra };
}

interface FakeChildProcess extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
}

function createFakeChild(pid = 5000): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinChunks = [];
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk: string) => child.stdinChunks.push(chunk));
  return child;
}

describe('contextCompactor — defaults & token estimate', () => {
  it('exposes safe defaults per Contract UI v3.6 §1', () => {
    expect(DEFAULT_CONTEXT_COMPACTION_CONFIG).toMatchObject({
      enabled: true,
      highWaterTokens: 28000,
      lowWaterTokens: 12000,
      preserveRecentMessages: 6,
      toolOutputMaxChars: 3200,
      cliSegmentMaxTurns: 12,
      semanticSummaryEnabled: true,
    });
    expect(createDefaultCompactionConfig()).toEqual(DEFAULT_CONTEXT_COMPACTION_CONFIG);
    expect(normalizeCompactionConfig({ highWaterTokens: 500, lowWaterTokens: 9999 })).toMatchObject({
      highWaterTokens: 500,
      lowWaterTokens: 500,
    });
    expect(DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS).toBe(600);
    expect(DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS).toBe(8000);
    expect(DEFAULT_COMPACT_RETURN_MAX_TOKENS).toBe(800);
  });

  it('estimates tokens with Math.ceil(utf8Bytes / 3.2)', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(32))).toBe(Math.ceil(32 / 3.2));
    expect(estimateTokens('你好')).toBe(Math.ceil(6 / 3.2));
  });

  it('registers hub/contextCompactor.js in REQUIRED_BUILD_FILES (76 entries)', () => {
    expect(REQUIRED_BUILD_FILES).toContain('hub/contextCompactor.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/timezone.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/workbuddyProfiles.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/workbuddyAuthService.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/quota/workbuddyJsonlLedger.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/routingPlan.js');
    expect(REQUIRED_BUILD_FILES.length).toBe(76);
  });
});

describe('contextCompactor — foldToolOutput', () => {
  it('strips ANSI escape codes and preserves short normal text', () => {
    expect(foldToolOutput('\x1b[31mred\x1b[0m text')).toBe('red text');
    expect(foldToolOutput('short output\nline 2')).toBe('short output\nline 2');
  });

  it('truncates single minified/base64 lines >1000 chars', () => {
    const hugeLine = 'A'.repeat(1500);
    const folded = foldToolOutput(hugeLine);
    expect(folded).toContain('[minified/binary content truncated]');
    expect(folded.length).toBeLessThan(1100);
    expect(folded.startsWith('A'.repeat(1000))).toBe(true);
  });

  it('keeps first 30 + last 50 lines with middle placeholder when >80 lines', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `LINE-${String(i).padStart(3, '0')}`);
    const folded = foldToolOutput(lines.join('\n'));
    expect(folded).toContain('LINE-000');
    expect(folded).toContain('LINE-029');
    expect(folded).not.toContain('LINE-030');
    expect(folded).not.toContain('LINE-069');
    expect(folded).toContain('LINE-070');
    expect(folded).toContain('LINE-119');
    expect(folded).toMatch(
      /\.\.\. \[已自动折叠中间 40 行 \/ \d+ 字符以节省上下文；如需细节请按行号范围分段读取\] \.\.\./,
    );
  });

  it('folds text over toolOutputMaxChars even with <=80 lines', () => {
    const lines = ['HEAD-LINE', 'B'.repeat(1100), 'C'.repeat(1100), 'D'.repeat(1100), 'TAIL-LINE'];
    const folded = foldToolOutput(lines.join('\n'), { maxChars: 1200 });
    expect(folded).toContain('HEAD-LINE');
    expect(folded).toContain('TAIL-LINE');
    expect(folded).toContain('已自动折叠中间');
    expect(folded.length).toBeLessThanOrEqual(1200);
  });

  it('folds oversized tool outputs inside multi-turn message arrays', () => {
    const messages: ContextMessage[] = [
      { role: 'tool', name: 'read_file', target: 'a.ts', content: 'x\n'.repeat(150) },
    ];
    const folded = foldMessageToolOutputs(messages, { maxChars: 500 });
    expect(folded.changed).toBe(true);
    expect(folded.foldedCount).toBe(1);
    expect(folded.savedTokensEst).toBeGreaterThan(0);
    expect(String(folded.messages[0].content)).toContain('已自动折叠中间');
  });
});

describe('contextCompactor — compactMessagesIfNeeded hysteresis & anchors', () => {
  const compactionConfig = {
    enabled: true,
    highWaterTokens: 500,
    lowWaterTokens: 120,
    preserveRecentMessages: 2,
    semanticSummaryEnabled: true,
  };

  it('returns original array untouched (same reference) when <= highWaterTokens', async () => {
    const messages: ContextMessage[] = [
      repeatedMessage('system', 'sys'),
      repeatedMessage('user', 'u1'),
      repeatedMessage('assistant', 'a1'),
      repeatedMessage('user', 'u2'),
    ];
    expect(messages.reduce((s, m) => s + estimateTokens(String(m.content)), 0)).toBeLessThanOrEqual(500);
    const result = await compactMessagesIfNeeded(messages, compactionConfig);
    expect(result.messages).toBe(messages);
    expect(result.compacted).toBe(false);
    expect(result.compactionCount).toBe(0);
    expect(result.savedTokensEst).toBe(0);
    expect(result.phase).toBe('none');
  });

  it('applies Phase A deterministic tombstones (0 tokens) and stops when <= lowWaterTokens', async () => {
    const summarize = vi.fn(async () => 'should not be called');
    const messages: ContextMessage[] = [
      repeatedMessage('system', 'SYS-ANCHOR'),
      repeatedMessage('user', 'FIRST-USER-ANCHOR'),
      { role: 'tool', name: 'read_file', target: 'src/big.ts', status: 'ok', content: 'A'.repeat(1800) },
      { role: 'tool', name: 'grep', target: 'TODO', status: 'error', content: 'B'.repeat(1800) },
      repeatedMessage('assistant', 'RECENT-1'),
      repeatedMessage('user', 'RECENT-2'),
    ];
    const result = await compactMessagesIfNeeded(messages, { ...compactionConfig, summarize });

    expect(summarize).not.toHaveBeenCalled();
    expect(result.phase).toBe('A');
    expect(result.compacted).toBe(true);
    expect(result.compactionCount).toBe(2);
    expect(result.savedTokensEst).toBeGreaterThan(0);
    // Anchors preserved verbatim and in order.
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages[1]).toEqual(messages[1]);
    expect(result.messages[result.messages.length - 2]).toEqual(messages[4]);
    expect(result.messages[result.messages.length - 1]).toEqual(messages[5]);
    // Middle tool messages replaced with single-line tombstones.
    const tombstone1 = String(result.messages[2].content);
    const tombstone2 = String(result.messages[3].content);
    expect(tombstone1).toMatch(/^\[Compacted Tool Result: read_file\(src\/big\.ts\) -> ok, ~\d+ tokens\]$/);
    expect(tombstone2).toMatch(/^\[Compacted Tool Result: grep\(TODO\) -> error, ~\d+ tokens\]$/);
    // Original messages never mutated.
    expect(String(messages[2].content)).toBe('A'.repeat(1800));
  });

  it('replaces middle tool_result content blocks with tombstones', async () => {
    const messages: ContextMessage[] = [
      repeatedMessage('system', 'SYS'),
      repeatedMessage('user', 'FIRST'),
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', name: 'write_file', content: 'C'.repeat(2500) },
        ],
      },
      repeatedMessage('assistant', 'RECENT'),
      repeatedMessage('user', 'RECENT-2'),
    ];
    const result = await compactMessagesIfNeeded(messages, {
      ...compactionConfig,
      highWaterTokens: 300,
      lowWaterTokens: 100,
      preserveRecentMessages: 2,
      semanticSummaryEnabled: false,
    });
    const blocks = result.messages[2].content as Array<Record<string, unknown>>;
    expect(String(blocks[0].content)).toMatch(/^\[Compacted Tool Result: write_file\(.*\) -> ok, ~\d+ tokens\]$/);
  });

  it('preserves all system messages, first user, and last preserveRecentMessages anchors', async () => {
    const messages: ContextMessage[] = [
      repeatedMessage('system', 'SYS-1'),
      repeatedMessage('user', 'FIRST-USER'),
      { role: 'tool', name: 't1', content: 'x'.repeat(1000) },
      repeatedMessage('system', 'SYS-MID'),
      repeatedMessage('assistant', 'a-mid'),
      repeatedMessage('assistant', 'RECENT-A'),
      repeatedMessage('user', 'RECENT-B'),
    ];
    const result = await compactMessagesIfNeeded(messages, {
      ...compactionConfig,
      highWaterTokens: 300,
      lowWaterTokens: 100,
      preserveRecentMessages: 2,
      semanticSummaryEnabled: false,
    });
    expect(result.messages.map((m) => m.content)).toContain('SYS-1');
    expect(result.messages.map((m) => m.content)).toContain('FIRST-USER');
    expect(result.messages.map((m) => m.content)).toContain('SYS-MID');
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2));
  });
});

describe('contextCompactor — Phase B semantic summary & fallback', () => {
  const bigMiddle: ContextMessage[] = [
    repeatedMessage('system', 'SYSTEM-ANCHOR'),
    repeatedMessage('user', 'FIRST-USER-ANCHOR'),
    repeatedMessage('assistant', 'MIDDLE-ASSISTANT-' + 'a'.repeat(1200)),
    repeatedMessage('user', 'MIDDLE-USER-' + 'b'.repeat(1200)),
    repeatedMessage('assistant', 'MIDDLE-ASSISTANT-2-' + 'c'.repeat(1200)),
    repeatedMessage('user', 'RECENT-1'),
    repeatedMessage('assistant', 'RECENT-2'),
  ];
  const config = {
    enabled: true,
    highWaterTokens: 500,
    lowWaterTokens: 100,
    preserveRecentMessages: 2,
    semanticSummaryEnabled: true,
  };

  it('calls summarizer with maxTokens=600 / timeout=8000ms and wraps <compacted_context> sections', async () => {
    let captured: { maxTokens?: number; timeoutMs?: number } = {};
    const result = await compactMessagesIfNeeded(bigMiddle, {
      ...config,
      summarize: async (_messages, opts) => {
        captured = { maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs };
        return '已修改文件与关键改动: fileA.ts\n已验证事实与测试结论: vitest passed\n当前阻塞点与下一步待办: finish UI';
      },
    });
    expect(captured).toEqual({ maxTokens: 600, timeoutMs: 8000 });
    expect(result.phase).toBe('B');
    expect(result.compacted).toBe(true);
    expect(result.compactionCount).toBeGreaterThan(0);
    expect(result.savedTokensEst).toBeGreaterThan(0);
    expect(result.messages[0]).toEqual(bigMiddle[0]);
    expect(result.messages[1]).toEqual(bigMiddle[1]);
    const summaryMsg = result.messages[2];
    expect(String(summaryMsg.content)).toContain('<compacted_context>');
    for (const heading of COMPACTED_CONTEXT_SECTIONS) {
      expect(String(summaryMsg.content)).toContain(heading);
    }
    expect(String(summaryMsg.content)).toContain('fileA.ts');
    expect(result.messages.slice(-2)).toEqual(bigMiddle.slice(-2));
  });

  it('enforces summary token budget <= 600 tokens even when callback returns huge text', async () => {
    const result = await compactMessagesIfNeeded(bigMiddle, {
      ...config,
      summarize: async () => 'D'.repeat(12000),
    });
    expect(result.phase).toBe('B');
    const summaryContent = String(result.messages[2].content);
    expect(estimateTokens(summaryContent)).toBeLessThanOrEqual(620);
    for (const heading of COMPACTED_CONTEXT_SECTIONS) {
      expect(summaryContent).toContain(heading);
    }
  });

  it('gracefully falls back to Phase A + dropping oldest middle turns on timeout', async () => {
    const result = await compactMessagesIfNeeded(bigMiddle, {
      ...config,
      timeoutMs: 25,
      summarize: () => new Promise<string>(() => undefined),
    });
    expect(result.phase).toBe('A');
    expect(result.fallbackUsed).toBe(true);
    expect(result.compacted).toBe(true);
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.messages[0]).toEqual(bigMiddle[0]);
    expect(result.messages[1]).toEqual(bigMiddle[1]);
    expect(result.messages.slice(-2)).toEqual(bigMiddle.slice(-2));
    expect(result.afterTokens).toBeLessThanOrEqual(config.lowWaterTokens);
  });

  it('gracefully falls back on summarizer error without throwing', async () => {
    const result = await compactMessagesIfNeeded(bigMiddle, {
      ...config,
      summarize: async () => {
        throw new Error('summary provider outage');
      },
    });
    expect(result.phase).toBe('A');
    expect(result.fallbackUsed).toBe(true);
    expect(result.compacted).toBe(true);
    expect(result.droppedMessages).toBeGreaterThan(0);
  });

  it('skips Phase B when semanticSummaryEnabled is false', async () => {
    const summarize = vi.fn(async () => 'should-not-run');
    const result = await compactMessagesIfNeeded(bigMiddle, {
      ...config,
      semanticSummaryEnabled: false,
      summarize,
    });
    expect(summarize).not.toHaveBeenCalled();
    expect(result.phase).toBe('none');
    expect(result.messages).toBe(bigMiddle);
  });
});

describe('contextCompactor — buildCompactReturnDirective', () => {
  it('builds and appends the concise <=800-token return constraint', () => {
    const directive = buildCompactReturnDirective();
    expect(directive).toContain('<= 800 tokens');
    expect(directive).toContain('修改文件');
    expect(directive).toContain('核心改动');
    expect(directive).toContain('验证结果');
    expect(directive).toContain('未决问题');
    expect(directive).toMatch(/full-file dumps/i);
    expect(directive).toMatch(/huge raw logs/i);

    const appended = buildCompactReturnDirective({ prompt: 'Fix the bug' });
    expect(appended.startsWith('Fix the bug')).toBe(true);
    expect(appended).toContain('[CONCISE RETURN CONSTRAINT]');
    expect(buildCompactReturnDirective({ maxTokens: 400 })).toContain('<= 400 tokens');
  });
});

describe('contextCompactor — apiAgent multi-turn integration', () => {
  it('folds tool outputs, compacts, injects directive, and returns compaction stats', async () => {
    const seenBodies: any[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      seenBodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'done' } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const provider = makeProvider();
    const messages: ContextMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'first user' },
      { role: 'tool', name: 'read_file', target: 'big.log', status: 'ok', content: 'x'.repeat(4000) },
      { role: 'assistant', content: 'mid assistant ' + 'y'.repeat(1200) },
      { role: 'user', content: 'recent-1' },
      { role: 'assistant', content: 'recent-2' },
    ];

    const result = await runApiAgentTask({
      provider,
      model: makeModel(),
      apiKey: 'test-dummy-key',
      prompt: 'continue',
      messages,
      compaction: {
        enabled: true,
        highWaterTokens: 300,
        lowWaterTokens: 120,
        preserveRecentMessages: 2,
        toolOutputMaxChars: 400,
        semanticSummaryEnabled: true,
      },
      summarize: async () =>
        '已修改文件与关键改动: a.ts\n已验证事实与测试结论: ok\n当前阻塞点与下一步待办: none',
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result.text).toBe('done');
    expect(result.compactionCount).toBeGreaterThan(0);
    expect(result.savedTokensEst).toBeGreaterThan(0);
    expect(result.compactionPhase).toBe('B');
    const body = seenBodies[0];
    expect(JSON.stringify(body.messages)).toContain('<compacted_context>');
    expect(JSON.stringify(body.messages)).not.toContain('x'.repeat(4000));
    expect(JSON.stringify(body.messages)).toContain('[CONCISE RETURN CONSTRAINT]');
    const userWithDirective = body.messages.find(
      (m: any) => typeof m.content === 'string' && m.content.includes('[CONCISE RETURN CONSTRAINT]'),
    );
    expect(userWithDirective).toBeTruthy();
  });
});

describe('contextCompactor — CliSubagentDriver folding, segmentation & stream isolation', () => {
  it('folds oversized embedded inbound blocks and defaults/caps --max-turns to 12', async () => {
    const child = createFakeChild(6001);
    let capturedArgs: string[] = [];
    const spawnImpl = ((_cmd: string, args: string[]) => {
      capturedArgs = args;
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ type: 'result', session_id: 's1', result: 'ok' }) + '\n');
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const bigContext = `<tool_output>\n${Array.from({ length: 120 }, (_, i) => `ROW-${i}`).join('\n')}\n</tool_output>`;
    const result = await runCliSubagentTask({
      prompt: 'Analyze the log',
      context: bigContext,
      binary: { available: true, command: 'codebuddy', source: 'path' },
      spawnImpl,
    });

    expect(capturedArgs).toEqual(
      expect.arrayContaining(['--max-turns', '12']),
    );
    const stdin = child.stdinChunks.join('');
    expect(stdin).toContain('Analyze the log');
    expect(stdin).toContain('已自动折叠中间');
    expect(stdin).not.toContain('ROW-60');
    expect(result.segmentsUsed).toBe(1);
    expect(result.compactionCount).toBeGreaterThan(0);
    expect(result.savedTokensEst).toBeGreaterThan(0);

    // Explicitly requesting >12 turns is still capped at cliSegmentMaxTurns (12) per run.
    const plan = planCliSegments(36);
    expect(plan).toMatchObject({ segmentMaxTurns: 12, segments: 3, requiresContinuation: true });
  });

  it('continues with a compacted summary in a fresh stateless CLI session after max turns', async () => {
    const children: FakeChildProcess[] = [];
    const argsList: string[][] = [];
    let call = 0;

    const spawnImpl = ((_cmd: string, args: string[]) => {
      call += 1;
      const child = createFakeChild(7000 + call);
      children.push(child);
      argsList.push(args);
      queueMicrotask(() => {
        if (call === 1) {
          // Segment 1 hits max turns; raw tool body must not leak into summary.
          child.stdout.write(
            JSON.stringify({
              type: 'tool_use',
              name: 'read_file',
              input: { path: 'secret.ts' },
              content: 'SECRET_RAW_TOOL_BODY_1234567890',
            }) + '\n',
          );
          child.stdout.write(
            JSON.stringify({
              type: 'assistant',
              session_id: 'sess-seg-1',
              text: 'Segment 1 progress: updated a.ts',
              usage: { input_tokens: 100, output_tokens: 20, credits_used: 1 },
            }) + '\n',
          );
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              subtype: 'error_max_turns',
              stop_reason: 'max_turns',
              session_id: 'sess-seg-1',
              usage: { input_tokens: 100, output_tokens: 20, credits_used: 1 },
            }) + '\n',
          );
          child.stdout.end();
          child.emit('close', 0);
        } else {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              session_id: 'sess-seg-2-fresh',
              result: 'Segment 2 completed cleanly',
              usage: { input_tokens: 50, output_tokens: 10, credits_used: 0.5 },
            }) + '\n',
          );
          child.stdout.end();
          child.emit('close', 0);
        }
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const progressPreviews: Array<string | undefined> = [];
    const result = await runCliSubagentTask({
      prompt: 'Refactor module',
      maxTurns: 24,
      resumeSessionId: 'prev-session-abc',
      binary: { available: true, command: 'codebuddy', source: 'path' },
      spawnImpl,
      onProgress: (info) => progressPreviews.push(info.textPreview),
    });

    expect(call).toBe(2);
    // Segment 1 resumes the caller-supplied session with per-run cap 12.
    expect(argsList[0]).toEqual(expect.arrayContaining(['--max-turns', '12', '--resume', 'prev-session-abc']));
    // Segment 2 is a fresh stateless session (no --resume) seeded by compacted summary.
    expect(argsList[1]).toEqual(expect.arrayContaining(['--max-turns', '12']));
    expect(argsList[1]).not.toContain('--resume');
    expect(argsList[1]).not.toContain('prev-session-abc');

    const continuationStdin = children[1].stdinChunks.join('');
    expect(continuationStdin).toContain('[Segment Continuation #2/2');
    expect(continuationStdin).toContain('<previous_segment_summary>');
    expect(continuationStdin).toContain('Segment 1 progress: updated a.ts');
    expect(continuationStdin).not.toContain('SECRET_RAW_TOOL_BODY_1234567890');

    expect(result.segmentsUsed).toBe(2);
    expect(result.sessionId).toBe('sess-seg-2-fresh');
    expect(result.text).toBe('Segment 2 completed cleanly');
    expect(result.usage.input).toBe(150);
    expect(result.usage.output).toBe(30);
    expect(result.usage.creditsUsed).toBe(1.5);
    expect(result.compactionCount).toBeGreaterThanOrEqual(1);
    // Raw tool frames never leak into visible progress previews.
    expect(progressPreviews.join('\n')).not.toContain('SECRET_RAW_TOOL_BODY_1234567890');
  });

  it('ignores raw tool frames in accumulator and helper exports stay sanitized', () => {
    const acc = createStreamJsonAccumulator();
    acc.push({
      type: 'tool_use',
      name: 'run_cmd',
      content: 'RAW_TOOL_PAYLOAD_SHOULD_NOT_APPEAR',
      text: 'should also be ignored?',
    });
    acc.push({ type: 'assistant', content: [{ type: 'tool_result', content: 'RAW_TOOL_RESULT_BODY' }] });
    acc.push({ type: 'assistant', text: 'Visible answer' });
    expect(acc.getText()).toBe('Visible answer');

    const folded = foldInboundCliPrompt('short prompt');
    expect(folded.changed).toBe(false);
    const summary = extractSegmentSummary('ok '.repeat(500), { maxChars: 300 });
    expect(summary.length).toBeLessThanOrEqual(320);
    const continuation = buildSegmentContinuationPrompt('do work', summary, 2, 3);
    expect(continuation).toContain('[Segment Continuation #2/3');
  });
});

describe('contextCompactor — zero-body SSE/history guard & hub observability', () => {
  it('strips messages, raw tool outputs, and oversized stream-json chunks from payloads/logs', () => {
    const rawStreamLine = JSON.stringify({
      type: 'assistant',
      session_id: 'sess-raw',
      message: { content: [{ type: 'tool_use', input: { data: 'Z'.repeat(1500) } }] },
      usage: { input_tokens: 10 },
    });
    expect(isRawStreamJsonChunk(rawStreamLine)).toBe(true);
    expect(sanitizeHistoryLogLine(rawStreamLine)).toBeNull();
    expect(sanitizeHistoryLogLine('policy: allowed')).toBe('policy: allowed');
    expect(sanitizeHistoryLogLine(`ok ${'L'.repeat(2500)}`)!.length).toBeLessThanOrEqual(2000);

    const sanitized = sanitizeZeroBodyPayload({
      ok: true,
      messages: [{ role: 'user', content: 'secret history' }],
      toolOutput: 'raw tool output',
      toolResult: 'raw result',
      nested: {
        rawStreamJsonChunks: ['raw'],
        keep: 'value',
        logs: ['normal', rawStreamLine],
      },
    }) as Record<string, any>;

    expect(sanitized.ok).toBe(true);
    expect(sanitized.messages).toBeUndefined();
    expect(sanitized.toolOutput).toBeUndefined();
    expect(sanitized.toolResult).toBeUndefined();
    expect(sanitized.nested.rawStreamJsonChunks).toBeUndefined();
    expect(sanitized.nested.keep).toBe('value');
    expect(sanitized.nested.logs).toEqual(['normal']);
  });

  it('loads optional compaction config with safe defaults & exposes /_hub/state and /_hub/compaction', async () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'compaction.json'),
      JSON.stringify({ highWaterTokens: 15000, preserveRecentMessages: 4 }),
      'utf8',
    );
    const loaded = loadHubConfigs(hubDir);
    expect(loaded.compaction).toMatchObject({
      enabled: true,
      highWaterTokens: 15000,
      lowWaterTokens: 12000,
      preserveRecentMessages: 4,
      toolOutputMaxChars: 3200,
      cliSegmentMaxTurns: 12,
      semanticSummaryEnabled: true,
    });
    expect(normalizeConfigFromConfig({ lowWaterTokens: 9000 }).lowWaterTokens).toBe(9000);

    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      compaction: { lowWaterTokens: 11000 },
    });
    try {
      const request = (
        method: string,
        urlPath: string,
        body?: unknown,
      ): Promise<{ status: number; text: string; json: any }> =>
        new Promise((resolve, reject) => {
          const payload = body === undefined ? undefined : JSON.stringify(body);
          const req = http.request(
            {
              host: '127.0.0.1',
              port: runtime.port,
              method,
              path: urlPath,
              headers: {
                Authorization: `Bearer ${runtime.token}`,
                ...(payload
                  ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
                  : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json: any = text;
                try {
                  json = JSON.parse(text);
                } catch {
                  /* keep text */
                }
                resolve({ status: res.statusCode ?? 0, text, json });
              });
            },
          );
          req.on('error', reject);
          if (payload) req.write(payload);
          req.end();
        });

      const stateRes = await request('GET', '/_hub/state');
      expect(stateRes.status).toBe(200);
      expect(stateRes.json.compaction).toMatchObject({
        enabled: true,
        highWaterTokens: 15000,
        lowWaterTokens: 11000,
        preserveRecentMessages: 4,
        cliSegmentMaxTurns: 12,
      });

      const compactionRes = await request('GET', '/_hub/compaction');
      expect(compactionRes.status).toBe(200);
      expect(compactionRes.json.ok).toBe(true);
      expect(compactionRes.json.compaction.highWaterTokens).toBe(15000);
      expect(compactionRes.json.stats).toEqual({
        totalCompactions: 0,
        savedTokensEst: 0,
        tasksWithCompaction: 0,
      });

      // History store zero-body guard on upsertTask & appendTaskLog.
      const rawStreamLine = JSON.stringify({
        type: 'assistant',
        session_id: 'raw',
        message: { content: [{ type: 'tool_use', input: { body: 'RAW_HISTORY_BODY' } }] },
      });
      runtime.store.upsertTask({
        taskId: 'hist-1',
        tool: 'offload_fast_task',
        status: 'completed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        logs: ['normal log', rawStreamLine],
        messages: [{ role: 'user', content: 'FULL_MESSAGES_SHOULD_NOT_PERSIST' }],
        toolOutput: 'RAW_TOOL_OUTPUT_SHOULD_NOT_PERSIST',
        compactionCount: 3,
        savedTokensEst: 900,
      } as any);
      runtime.store.appendTaskLog('hist-1', rawStreamLine);

      const persisted = runtime.store.getState().tasks.find((t) => t.taskId === 'hist-1') as any;
      expect(persisted).toBeTruthy();
      expect(persisted.compactionCount).toBe(3);
      expect(persisted.savedTokensEst).toBe(900);
      expect(persisted.messages).toBeUndefined();
      expect(persisted.toolOutput).toBeUndefined();
      expect(persisted.logs).toEqual(['normal log']);
      expect(JSON.stringify(persisted)).not.toContain('FULL_MESSAGES_SHOULD_NOT_PERSIST');
      expect(JSON.stringify(persisted)).not.toContain('RAW_TOOL_OUTPUT_SHOULD_NOT_PERSIST');
      expect(JSON.stringify(persisted)).not.toContain('RAW_HISTORY_BODY');

      const compactionRes2 = await request('GET', '/_hub/compaction');
      expect(compactionRes2.json.stats).toEqual({
        totalCompactions: 3,
        savedTokensEst: 900,
        tasksWithCompaction: 1,
      });
    } finally {
      await runtime.stop();
    }
  });

  it('SSE /_hub/events stream omits full messages, raw tool outputs and oversized stream-json chunks', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
    });
    try {
      const rawStreamLine = JSON.stringify({
        type: 'assistant',
        session_id: 'sse-raw',
        message: { content: [{ type: 'tool_use', input: { data: 'SSE_RAW_STREAM_SECRET' } }] },
        usage: { input_tokens: 1 },
      });
      let received = '';
      const waitForSecretAttempt = new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: runtime.port,
            method: 'GET',
            path: '/_hub/events',
            headers: { authorization: `Bearer ${runtime.token}`, accept: 'text/event-stream' },
          },
          (res) => {
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              received += chunk;
              if (chunk.includes('event: ready')) {
                runtime.store.upsertTask({
                  taskId: 'sse-task',
                  tool: 'offload_fast_task',
                  status: 'running',
                  startedAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  logs: [rawStreamLine, 'SSE_NORMAL_LOG'],
                  messages: [{ role: 'user', content: 'SSE_FULL_MESSAGES_SECRET' }],
                  toolOutput: 'SSE_RAW_TOOL_OUTPUT_SECRET',
                } as any);
              }
              if (received.includes('sse-task')) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on('error', (err) => {
          if (received.includes('sse-task')) resolve();
          else reject(err);
        });
        req.end();
        const timeout = setTimeout(() => reject(new Error('timeout waiting for SSE state update')), 5000);
        timeout.unref?.();
      });
      await waitForSecretAttempt;
      expect(received).toContain('event: state');
      expect(received).toContain('SSE_NORMAL_LOG');
      expect(received).not.toContain('SSE_FULL_MESSAGES_SECRET');
      expect(received).not.toContain('SSE_RAW_TOOL_OUTPUT_SECRET');
      expect(received).not.toContain('SSE_RAW_STREAM_SECRET');
      expect(received).not.toContain('"messages"');
    } finally {
      await runtime.stop();
    }
  });
});

describe('contextCompactor — TaskManager recording stats', () => {
  function seedProviderConfigs(dataDir: string): void {
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [makeProvider('alpha', { base_url: 'https://alpha.invalid/v1' })],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          solo: { label: 'Solo', chain: ['alpha'], fallback_on: ['rate_limit', 'error'] },
        },
      }),
      'utf8',
    );
  }

  it('records compactionCount & savedTokensEst on TaskResult and TaskSnapshot (API path)', async () => {
    const dataDir = makeTempDir();
    seedProviderConfigs(dataDir);
    const store = new HubStateStore({
      dataDir,
      watch: false,
      env: { ALPHA_KEY: 'sk-alpha' } as NodeJS.ProcessEnv,
      compaction: {
        enabled: true,
        highWaterTokens: 250,
        lowWaterTokens: 100,
        preserveRecentMessages: 2,
        toolOutputMaxChars: 300,
        semanticSummaryEnabled: true,
      },
    });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'api done' } }],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const tasks = new TaskManager({
      store,
      quota,
      resolveDeps: { env: { ALPHA_KEY: 'sk-alpha' } as NodeJS.ProcessEnv },
      fetch: fetchMock as unknown as typeof fetch,
      summarize: async () => '已修改文件与关键改动: a.ts\n已验证事实与测试结论: ok\n当前阻塞点与下一步待办: none',
    });

    const messages: ContextMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'first' },
      { role: 'tool', name: 'read_file', target: 'big.ts', status: 'ok', content: 'X'.repeat(3000) },
      { role: 'assistant', content: 'mid ' + 'Y'.repeat(900) },
      { role: 'user', content: 'recent-1' },
      { role: 'assistant', content: 'recent-2' },
    ];
    const result = await tasks.runOffload({
      prompt: 'continue',
      tier: 'solo',
      messages,
    });
    expect(result.compactionCount).toBeGreaterThan(0);
    expect(result.savedTokensEst).toBeGreaterThan(0);
    const snap = store.getState().tasks.find((t) => t.taskId === result.taskId)!;
    expect(snap.compactionCount).toBe(result.compactionCount);
    expect(snap.savedTokensEst).toBe(result.savedTokensEst);
  });

  it('records compactionCount & savedTokensEst on TaskResult and TaskSnapshot (CLI path)', async () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy',
            label: 'WorkBuddy',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            models: [{ id: 'workbuddy-default', context_window: 200000 }],
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          solo_cli: { label: 'Solo CLI', chain: ['workbuddy:active'], fallback_on: ['error'] },
        },
      }),
      'utf8',
    );
    const store = new HubStateStore({
      dataDir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
      compaction: { cliSegmentMaxTurns: 12 },
    });
    store.setWorkbuddyConfig({ enabled: true, selectedModel: 'workbuddy-default', auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir });
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      expect(opts.compaction).toMatchObject({ cliSegmentMaxTurns: 12 });
      return {
        text: 'cli done',
        sessionId: 'sess-cli',
        model: 'workbuddy-default',
        usage: { input: 50, output: 20, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
        compactionCount: 2,
        savedTokensEst: 640,
      };
    });
    const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask });
    const result = await tasks.runOffload({
      prompt: 'do cli',
      tier: 'solo_cli',
    });
    expect(result.compactionCount).toBe(2);
    expect(result.savedTokensEst).toBe(640);
    const snap = store.getState().tasks.find((t) => t.taskId === result.taskId)!;
    expect(snap.compactionCount).toBe(2);
    expect(snap.savedTokensEst).toBe(640);
  });
});
