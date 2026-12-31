export declare const NEWEST_TODO: string
export declare const TIMEOUT_MS: number
export declare function namedVersions(skill: string): { place: string; version: string }[]
export declare function exampleProblems(skill: string, newest: string): string[]
export declare function bindingProblems(binding: string, newest: string): string[]
export declare function newestTodo(get?: typeof fetch, wait?: number): Promise<string>
