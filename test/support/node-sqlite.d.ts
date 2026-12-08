// Just the Node surfaces the tests use (tsconfig has Workers types, not Node's).
declare module "node:fs" {
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function statSync(path: string): { isDirectory(): boolean };
  export function mkdtempSync(prefix: string): string;
  export function writeFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function utimesSync(path: string, atime: Date, mtime: Date): void;
  export function existsSync(path: string): boolean;
}
declare module "node:path" {
  export function join(...paths: string[]): string;
}
declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}
interface ImportMeta {
  url: string;
}
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown; run(...params: unknown[]): unknown };
  }
}
declare module "node:child_process" {
  export interface SpawnedProcess {
    stdout: { on(event: "data", listener: (data: string) => void): void };
    stderr: { on(event: "data", listener: (data: string) => void): void };
    on(event: "close", listener: (code: number | null) => void): void;
  }
  export function spawn(command: string, args?: readonly string[], options?: { env?: Record<string, string | undefined>; stdio?: unknown }): SpawnedProcess;
  export function spawnSync(command: string, args?: readonly string[], options?: { encoding?: string; env?: Record<string, string | undefined> }): { status: number | null; stdout: string; stderr: string };
}
declare module "node:http" {
  export interface IncomingMessage {
    url?: string;
    headers: Record<string, string | string[] | undefined>;
  }
  export interface ServerResponse {
    writeHead(status: number, headers?: Record<string, string>): void;
    end(body?: string): void;
  }
  export interface Server {
    listen(port: number, host: string, callback: () => void): void;
    address(): { port: number } | string | null;
    close(callback?: () => void): void;
    closeAllConnections(): void;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}
declare module "node:os" {
  export function tmpdir(): string;
}
