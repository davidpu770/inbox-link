// The few parts of Node the plugin uses, so a type check needs no package.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { shell: false; timeout: number; maxBuffer: number; windowsHide: boolean },
    done: (error: (Error & { code?: unknown; syscall?: string }) | null, stdout: string) => void,
  ): unknown
}
declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): { update(text: string): { digest(encoding: 'hex'): string } }
}
/** `resourcesPath`: of the Orca app whose worker this is; missing in Orca's test runner. */
declare const process: { platform: string; resourcesPath?: string }
