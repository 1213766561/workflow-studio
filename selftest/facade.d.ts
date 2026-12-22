interface Node<T> extends PromiseLike<T> {}
declare class ModelRef { private constructor(); private readonly modelRef: never }
declare function model(id: string): ModelRef;
interface AgentPersona { system?: string; model?: ModelRef | string; budget?: { webSearch?: number } }
interface Agent { ask<T = string>(instructions: string): Node<T> }
declare function agent(name?: string, persona?: string | AgentPersona): Agent;
declare const args: Readonly<Record<string, unknown>>;
declare const run: { readonly id: string; readonly resumedFrom?: string };
declare function log(message: string): void;
declare function report(item: unknown, artifactId?: string): void;
interface ArtifactRef { id: string; version: number }
interface ArtifactOptions { title?: string; description?: string; primary?: boolean }
interface ArtifactFileOptions extends ArtifactOptions { contentType?: string }
interface ArtifactField { field: string; label?: string; unit?: string }
declare const artifact: {
  file(id: string, path: string, opts?: ArtifactFileOptions): Promise<ArtifactRef>;
  markdown(id: string, content: string, opts?: ArtifactOptions): Promise<ArtifactRef>;
  chart(id: string, spec: unknown): void; table(id: string, spec: unknown): void; metrics(id: string, spec: unknown): void; board(id: string, spec: unknown): void;
};
declare function phase(name: string): void;
declare function hole<T>(name: string, prompt?: string): Promise<T>;
interface GrepMatch { path: string; line: number; text: string }
declare const files: { glob(pattern: string): Promise<string[]>; read(path: string): Promise<string>; grep(pattern: string, glob?: string): Promise<GrepMatch[]> };
interface GitStatus { branch?: string; clean: boolean; staged: string[]; unstaged: string[]; untracked: string[] }
interface GitCommit { hash: string; subject: string; author: string; date: string }
declare const git: { changedFiles(base?: string): Promise<string[]>; diff(base?: string, path?: string): Promise<string>; status(): Promise<GitStatus>; log(count?: number): Promise<GitCommit[]> };
interface WorldRunResult { exitCode: number; stdout: string; stderr: string }
declare const world: { run(cmd: string, args?: string[], opts?: { timeoutMs?: number; output?: "full" | "discard" | { tail: number } }): Promise<WorldRunResult> };
interface Channel<T> extends AsyncIterable<T> { send(item: T): void; close(): void }
declare function channel<T>(name?: string): Channel<T>;
declare function future<T>(body: () => Promise<T>): Promise<T>;
