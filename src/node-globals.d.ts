// The few Node APIs this package uses, so it builds without @types/node.
// Never emitted: public types must not refer to anything declared here.

interface NodeProcess {
  env: Record<string, string | undefined>;
  cwd(): string;
}
declare var process: NodeProcess;

declare class Buffer extends Uint8Array {
  static from(value: string | number[], encoding?: string): Buffer;
  toString(encoding?: string): string;
}

declare module 'node:fs' {
  export const promises: {
    readFile(path: string): Promise<Buffer>;
    writeFile(path: string, data: string | Uint8Array): Promise<void>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
    rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  };
}

declare module 'node:path' {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function extname(path: string): string;
  export function isAbsolute(path: string): boolean;
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): { toString(encoding: 'hex'): string };
}
