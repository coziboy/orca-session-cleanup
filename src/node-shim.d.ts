// Minimal Node typings so `tsc -p .` passes without installing @types/node.
declare module 'node:child_process' {
  interface Readable {
    setEncoding(enc: 'utf8'): void
    on(event: 'data', cb: (chunk: string) => void): void
  }
  export interface ChildProcess {
    stdin: { write(data: string): boolean; on(event: 'error', cb: (e: Error) => void): void }
    stdout: Readable
    stderr: Readable
    on(event: 'error', cb: (e: Error) => void): void
    on(event: 'exit', cb: () => void): void
    kill(): boolean
  }
  export function spawn(file: string, args: string[], options: { stdio: ['pipe', 'pipe', 'pipe'] }): ChildProcess
  export function execFile(
    file: string,
    args: string[],
    options: { timeout?: number; maxBuffer?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
}
declare module 'node:crypto' {
  export function randomUUID(): string
}
declare module 'node:net' {
  export interface Socket {
    setEncoding(enc: 'utf8'): void
    on(event: 'data', cb: (chunk: string) => void): Socket
    on(event: 'error', cb: (e: Error) => void): Socket
    on(event: 'close', cb: () => void): Socket
    write(data: string): boolean
    destroy(): void
  }
  export function createConnection(path: string): Socket
}
declare const process: { env: Record<string, string | undefined> }
