/**
 * ACE1 Compact Wire Format (借鉴 Gortex GCX1 紧凑线缆协议)
 *
 * 将 ContextPack 序列化为无 JSON/Markdown 样板开销的紧凑文本协议，
 * 支持 100% 无损往返解析 (round-trip)，显著降低 Agent/流水线间的 Token 与字节占用。
 */

import { SavingsLedger } from '../ledger/SavingsLedger.js';
import type { ContextPack } from './types.js';

export interface CompactWireSeed {
  filePath: string;
  chunkIndex: number;
  score: number;
  source: string;
}

export interface CompactWireSegment {
  startLine: number;
  endLine: number;
  breadcrumb?: string;
  content: string;
}

export interface CompactWireFile {
  filePath: string;
  segments: CompactWireSegment[];
}

export interface ParsedCompactContextPack {
  version: number;
  seeds: CompactWireSeed[];
  files: CompactWireFile[];
}

export interface CompactWireSavings {
  jsonBytes: number;
  compactBytes: number;
  byteSavingsPct: number;
  jsonTokens: number;
  compactTokens: number;
  tokenSavingsPct: number;
}

function escapeHeaderField(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * 将 ContextPack 编码为 ACE1 紧凑线缆格式
 */
export function serializeContextPackCompact(pack: ContextPack): string {
  const totalSegs = pack.files.reduce((sum, f) => sum + f.segments.length, 0);
  const lines: string[] = [
    `@ACE1 v=1 files=${pack.files.length} segs=${totalSegs} seeds=${pack.seeds.length}`,
  ];

  for (const seed of pack.seeds) {
    lines.push(
      `@S ${escapeHeaderField(seed.filePath)}#${seed.chunkIndex} ${seed.score.toFixed(4)} ${seed.source}`,
    );
  }

  for (const file of pack.files) {
    lines.push(`@F ${escapeHeaderField(file.filePath)}`);
    for (const seg of file.segments) {
      const bc = seg.breadcrumb ? ` [${escapeHeaderField(seg.breadcrumb)}]` : '';
      lines.push(`@C L${seg.startLine}-${seg.endLine}${bc}`);
      const contentLines = seg.text.split('\n');
      for (const line of contentLines) {
        // 对以 @ 开头的源码行进行双 @ 转义，保证协议指令行无歧义且可 100% 往返还原
        lines.push(line.startsWith('@') ? `@${line}` : line);
      }
      lines.push('@END');
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * 将 ACE1 紧凑格式无损反序列化为结构化数据
 */
export function parseContextPackCompact(wire: string): ParsedCompactContextPack {
  const rawLines = wire.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const header = rawLines[0] ?? '';
  const headerMatch = /^@ACE1\s+v=(\d+)\b/.exec(header);
  if (!headerMatch) {
    throw new Error('Invalid ACE1 compact wire header');
  }

  const version = Number.parseInt(headerMatch[1], 10);
  const seeds: CompactWireSeed[] = [];
  const files: CompactWireFile[] = [];

  let currentFile: CompactWireFile | null = null;
  let currentSeg: {
    startLine: number;
    endLine: number;
    breadcrumb?: string;
    lines: string[];
  } | null = null;

  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (currentSeg) {
      if (line === '@END') {
        if (!currentFile) {
          throw new Error(`Unexpected @END without active file at line ${i + 1}`);
        }
        currentFile.segments.push({
          startLine: currentSeg.startLine,
          endLine: currentSeg.endLine,
          ...(currentSeg.breadcrumb ? { breadcrumb: currentSeg.breadcrumb } : {}),
          content: currentSeg.lines.join('\n'),
        });
        currentSeg = null;
        continue;
      }
      currentSeg.lines.push(line.startsWith('@@') ? line.slice(1) : line);
      continue;
    }

    if (line.startsWith('@S ')) {
      const match = /^@S\s+(.+)#(\d+)\s+([0-9.eE+-]+)\s+(\S+)$/.exec(line);
      if (!match) {
        throw new Error(`Malformed @S record at line ${i + 1}`);
      }
      seeds.push({
        filePath: match[1],
        chunkIndex: Number.parseInt(match[2], 10),
        score: Number.parseFloat(match[3]),
        source: match[4],
      });
      continue;
    }

    if (line.startsWith('@F ')) {
      currentFile = {
        filePath: line.slice(3),
        segments: [],
      };
      files.push(currentFile);
      continue;
    }

    if (line.startsWith('@C ')) {
      if (!currentFile) {
        throw new Error(`Unexpected @C record before @F at line ${i + 1}`);
      }
      const match = /^@C\s+L(\d+)-(\d+)(?:\s+\[(.*)\])?$/.exec(line);
      if (!match) {
        throw new Error(`Malformed @C record at line ${i + 1}`);
      }
      currentSeg = {
        startLine: Number.parseInt(match[1], 10),
        endLine: Number.parseInt(match[2], 10),
        breadcrumb: match[3] || undefined,
        lines: [],
      };
      continue;
    }

    if (line.trim() === '') {
      continue;
    }

    throw new Error(`Unexpected directive at line ${i + 1}: ${line}`);
  }

  if (currentSeg) {
    throw new Error('Unterminated @C segment (missing @END)');
  }

  return { version, seeds, files };
}

/**
 * 度量 ACE1 紧凑格式相对标准 JSON 序列化的字节与 Token 节约率
 */
export function measureCompactWireSavings(pack: ContextPack): CompactWireSavings {
  const jsonPayload = JSON.stringify({
    seeds: pack.seeds.map((s) => ({
      filePath: s.filePath,
      chunkIndex: s.chunkIndex,
      score: Number(s.score.toFixed(4)),
      source: s.source,
    })),
    files: pack.files.map((f) => ({
      filePath: f.filePath,
      segments: f.segments.map((seg) => ({
        startLine: seg.startLine,
        endLine: seg.endLine,
        ...(seg.breadcrumb ? { breadcrumb: seg.breadcrumb } : {}),
        text: seg.text,
      })),
    })),
  });
  const compactPayload = serializeContextPackCompact(pack);

  const jsonBytes = Buffer.byteLength(jsonPayload, 'utf-8');
  const compactBytes = Buffer.byteLength(compactPayload, 'utf-8');
  const jsonTokens = SavingsLedger.estimateTokens(jsonPayload);
  const compactTokens = SavingsLedger.estimateTokens(compactPayload);

  const byteSavingsPct =
    jsonBytes > 0 ? Math.round(((jsonBytes - compactBytes) / jsonBytes) * 1000) / 10 : 0;
  const tokenSavingsPct =
    jsonTokens > 0 ? Math.round(((jsonTokens - compactTokens) / jsonTokens) * 1000) / 10 : 0;

  return {
    jsonBytes,
    compactBytes,
    byteSavingsPct,
    jsonTokens,
    compactTokens,
    tokenSavingsPct,
  };
}
