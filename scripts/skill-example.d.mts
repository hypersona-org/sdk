export declare const NEWEST_TODO: string
export declare function namedVersions(skill: string): { place: string; version: string }[]
export declare function exampleProblems(skill: string, newest: string): string[]
export declare function newestTodo(get?: typeof fetch): Promise<string>
