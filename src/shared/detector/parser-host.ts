// Loads the PowerShell grammar on first use. web-tree-sitter is imported only inside
// loadPowerShell(), so Bash-only checks never pay for the WebAssembly load. The caller supplies
// the wasm paths; where the bundle keeps them is decided by its host (Tasks 10 and 20).
import type { ParserHost, PowerShellParser } from './types';

export function createParserHost(assets: {
  powershellWasm: string;
  treeSitterWasm?: string;
}): ParserHost {
  let parser: Promise<PowerShellParser> | null = null;

  async function load(): Promise<PowerShellParser> {
    const { Parser, Language } = await import('web-tree-sitter');
    const wasm = assets.treeSitterWasm;
    await Parser.init(wasm === undefined ? undefined : { locateFile: () => wasm });
    const language = await Language.load(assets.powershellWasm);
    const p = new Parser();
    p.setLanguage(language);
    return p as unknown as PowerShellParser;
  }

  return {
    loadPowerShell(): Promise<PowerShellParser> {
      // A failed load is not cached, so a later call can try again.
      parser ??= load().catch((error: unknown) => {
        parser = null;
        throw error;
      });
      return parser;
    },
  };
}
