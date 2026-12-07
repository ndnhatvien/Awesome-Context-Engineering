import fsp from 'node:fs/promises';
import path from 'node:path';
import { formatReproBenchmarkMarkdown, runReproducibleBenchmark } from './reproBenchmark.js';

interface CliArgs {
  datasetPath: string;
  repoPath: string;
  kValues: number[];
  tokenBudget?: number;
  useWorkingTree: boolean;
  includeHybrid: boolean;
  jsonOut?: string;
  markdownOut?: string;
}

const DEFAULT_DATASET = 'benchmarks/ace-self-benchmark.v1.json';
const DEFAULT_K = [1, 3, 5];

function parseKValues(raw: string | undefined): number[] {
  if (!raw) return DEFAULT_K;
  const values = raw
    .split(',')
    .map((item) => Number.parseInt(item.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (values.length === 0) {
    throw new Error('Invalid --k value, expected comma-separated positive integers (e.g. 1,3,5)');
  }
  return [...new Set(values)].sort((a, b) => a - b);
}

function parseCliArgs(argv: string[]): CliArgs {
  const args = [...argv];
  let datasetPath = DEFAULT_DATASET;
  let repoPath = process.cwd();
  let kValues = DEFAULT_K;
  let tokenBudget: number | undefined;
  let useWorkingTree = false;
  let includeHybrid = false;
  let jsonOut: string | undefined;
  let markdownOut: string | undefined;

  while (args.length > 0) {
    const token = args.shift();
    if (!token) continue;

    if (token === '--') {
      continue;
    }
    if (token === '--dataset') {
      datasetPath = args.shift() ?? datasetPath;
      continue;
    }
    if (token === '--repo') {
      repoPath = args.shift() ?? repoPath;
      continue;
    }
    if (token === '--k') {
      kValues = parseKValues(args.shift());
      continue;
    }
    if (token === '--token-budget') {
      const parsed = Number.parseInt(args.shift() ?? '', 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--token-budget must be a positive integer');
      }
      tokenBudget = parsed;
      continue;
    }
    if (token === '--working-tree') {
      useWorkingTree = true;
      continue;
    }
    if (token === '--hybrid') {
      includeHybrid = true;
      continue;
    }
    if (token === '--json') {
      jsonOut = args.shift();
      continue;
    }
    if (token === '--markdown') {
      markdownOut = args.shift();
      continue;
    }
    if (!token.startsWith('-')) {
      datasetPath = token;
      continue;
    }
    throw new Error(`Unknown flag: ${token}`);
  }

  return {
    datasetPath,
    repoPath,
    kValues,
    tokenBudget,
    useWorkingTree,
    includeHybrid,
    jsonOut,
    markdownOut,
  };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await runReproducibleBenchmark({
    datasetPath: cli.datasetPath,
    repoPath: cli.repoPath,
    kValues: cli.kValues,
    tokenBudget: cli.tokenBudget,
    useWorkingTree: cli.useWorkingTree,
    includeHybrid: cli.includeHybrid,
  });

  const markdown = formatReproBenchmarkMarkdown(report);
  process.stdout.write(markdown);

  if (cli.markdownOut) {
    const outPath = path.resolve(cli.markdownOut);
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, markdown, 'utf-8');
  }

  if (cli.jsonOut) {
    const outPath = path.resolve(cli.jsonOut);
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
  }
}

main().catch((err) => {
  process.stderr.write(`Reproducible benchmark failed: ${(err as Error).message}\n`);
  process.exit(1);
});
