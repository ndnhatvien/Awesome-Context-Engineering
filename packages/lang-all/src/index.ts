import { createRuntime as createCRuntime } from '@nv876620-design/ace-lang-c';
import { createRuntime as createCppRuntime } from '@nv876620-design/ace-lang-cpp';
import { createRuntime as createCSharpRuntime } from '@nv876620-design/ace-lang-csharp';
import { createRuntime as createJavaRuntime } from '@nv876620-design/ace-lang-java';
import { createRuntime as createKotlinRuntime } from '@nv876620-design/ace-lang-kotlin';
import { createRuntime as createPhpRuntime } from '@nv876620-design/ace-lang-php';
import { createRuntime as createRubyRuntime } from '@nv876620-design/ace-lang-ruby';
import { createRuntime as createRustRuntime } from '@nv876620-design/ace-lang-rust';
import { createRuntime as createSwiftRuntime } from '@nv876620-design/ace-lang-swift';
import { createRuntime as createTypeScriptRuntime } from '@nv876620-design/ace-lang-typescript';
import type Parser from 'tree-sitter';

export interface LanguageRuntime {
  id: string;
  languages: readonly string[];
  canParse(language: string): boolean;
  getParser(language: string): Promise<Parser | null>;
  getGrammar?(language: string): Promise<unknown | null>;
}

class AllRuntime implements LanguageRuntime {
  id = 'plugin-all';

  private readonly runtimes: LanguageRuntime[] = [
    createTypeScriptRuntime(),
    createKotlinRuntime(),
    createCSharpRuntime(),
    createCppRuntime(),
    createJavaRuntime(),
    createRubyRuntime(),
    createCRuntime(),
    createPhpRuntime(),
    createRustRuntime(),
    createSwiftRuntime(),
  ];

  readonly languages = Array.from(new Set(this.runtimes.flatMap((runtime) => runtime.languages)));

  canParse(language: string): boolean {
    return this.runtimes.some((runtime) => runtime.canParse(language));
  }

  async getGrammar(language: string): Promise<unknown | null> {
    for (const runtime of this.runtimes) {
      if (!runtime.canParse(language) || typeof runtime.getGrammar !== 'function') continue;

      const grammar = await runtime.getGrammar(language);
      if (grammar) return grammar;
    }

    return null;
  }

  async getParser(language: string): Promise<Parser | null> {
    for (const runtime of this.runtimes) {
      if (!runtime.canParse(language)) continue;

      const parser = await runtime.getParser(language);
      if (parser) return parser;
    }

    return null;
  }
}

export function createRuntime(): LanguageRuntime {
  return new AllRuntime();
}
