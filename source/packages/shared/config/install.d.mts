// Types for install.mjs.

export interface InstallLayout {
  readonly marker: string;
  readonly dataDirEnv: string;
  readonly homeEnv: string;
  readonly homeFolder: string;
  readonly appFolder: string;
  readonly dataFolder: string;
  readonly pluginFolder: string;
  readonly currentFile: string;
  readonly writableFolders: readonly string[];
  readonly release: {
    readonly folder: string;
    readonly exclude: readonly string[];
    readonly keep: readonly string[];
    readonly assets: Readonly<Record<"linux" | "darwin" | "win32", string>>;
    readonly manifest: string;
  };
}

export interface InstallMarker {
  readonly id?: string;
  readonly version?: string;
  readonly data?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface InstallProblem {
  readonly file: string;
  readonly problem: "changed" | "missing";
}

export const LAYOUT: InstallLayout;
export const CODE_ROOT: string;
export const DATA_DIR: string;
export function readMarker(root?: string): InstallMarker | null;
export function dataDir(root?: string, env?: Readonly<Record<string, string | undefined>>): string;
export function ethpsHome(env?: Readonly<Record<string, string | undefined>>, platform?: string, home?: string): string;
export function sha256File(path: string): string;
export function fileHashes(root: string, files: Iterable<string>): Record<string, string>;
export function checkInstall(root?: string): { readonly installed: boolean; readonly problems: readonly InstallProblem[] };
export function installProblemMessage(problems: readonly InstallProblem[], root?: string): string;
export function claudeRulePath(path: string): string;
